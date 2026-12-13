/**
 * Zero-dependency OpenTelemetry exporter (OTLP/HTTP JSON) + A2A attributes.
 *
 * The federation already HAS the sink: `hermes-otelcol` (OTLP receiver on
 * 127.0.0.1:4320 → container 4318) exports to a local file and to Phoenix
 * (127.0.0.1:6006). arifOS already emits spans for its canonical tool calls
 * (`arifos_otel_wiring.py`). What was missing is an A2A PRODUCER — the AAA
 * gateway emits no spans at all, so agent calls were unmeasurable.
 *
 * No SDK, no npm dependency: OTLP/HTTP JSON over node:http. Endpoint comes
 * from the standard `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` variable so the
 * federation stays vendor-neutral (F13 local-first, no cloud egress).
 *
 * @module infrastructure/a2a/telemetry
 */

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomBytes } from "node:crypto";

export type OTelAttributeValue = string | number | boolean;

export interface OTelSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: number; // 3 = CLIENT
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, OTelAttributeValue>;
  statusCode: 0 | 1 | 2; // 0 UNSET, 1 OK, 2 ERROR
}

export interface ExportResult {
  ok: boolean;
  status: number;
  endpoint: string;
  error?: string;
}

/** Default = the federation's live collector (host 4320 → container OTLP 4318). */
export const DEFAULT_OTLP_ENDPOINT = "http://127.0.0.1:4320";

export function resolveOtlpEndpoint(explicit?: string): string {
  const base =
    explicit ??
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
    DEFAULT_OTLP_ENDPOINT;
  const trimmed = base.replace(/\/+$/, "");
  return trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
}

export function newTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

function encodeAttribute(value: OTelAttributeValue): Record<string, unknown> {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  return { stringValue: value };
}

/** Build the OTLP/HTTP JSON body for one span. */
export function buildOtlpPayload(span: OTelSpan, serviceName = "a2a-client") {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
        },
        scopeSpans: [
          {
            scope: { name: "a2a.client", version: "1.0.0" },
            spans: [
              {
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                name: span.name,
                kind: span.kind,
                startTimeUnixNano: span.startTimeUnixNano,
                endTimeUnixNano: span.endTimeUnixNano,
                attributes: Object.entries(span.attributes).map(([key, value]) => ({
                  key,
                  value: encodeAttribute(value),
                })),
                status: { code: span.statusCode },
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Export a span. Never throws: telemetry must not break the call it describes.
 */
export function exportSpan(
  span: OTelSpan,
  options: { endpoint?: string; serviceName?: string; timeoutMs?: number } = {},
): Promise<ExportResult> {
  const endpoint = resolveOtlpEndpoint(options.endpoint);
  const payload = JSON.stringify(buildOtlpPayload(span, options.serviceName ?? "a2a-client"));
  const url = new URL(endpoint);
  const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
  const timeoutMs = options.timeoutMs ?? 3000;

  return new Promise<ExportResult>((resolve) => {
    const req = transport(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            endpoint,
            error: status >= 200 && status < 300 ? undefined : `HTTP_${status}`,
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ ok: false, status: 0, endpoint, error: "TIMEOUT" });
    });
    req.on("error", (err: Error) => {
      resolve({ ok: false, status: 0, endpoint, error: err.message });
    });
    req.write(payload);
    req.end();
  });
}

/**
 * A2A + OTel semantic attributes for one call.
 *
 * `a2a.*` carries the protocol facts; `gen_ai.*` carries the agent facts, so
 * the same span is legible to a generic GenAI trace viewer and to an
 * A2A-aware one.
 */
export function a2aSpanAttributes(input: {
  method: string;
  grammar: string;
  protocolVersion: string;
  actorId: string;
  targetAgent: string;
  gatewayUrl: string;
  envelopeDid?: string;
  messageId?: string;
  taskId?: string;
  taskState?: string;
  errorCode?: number | null;
  errorReason?: string | null;
}): Record<string, OTelAttributeValue> {
  const url = new URL(input.gatewayUrl);
  const attrs: Record<string, OTelAttributeValue> = {
    "a2a.method": input.method,
    "a2a.grammar": input.grammar,
    "a2a.protocol.version": input.protocolVersion,
    "a2a.agent.name": input.targetAgent,
    "a2a.gateway.url": input.gatewayUrl,
    "server.address": url.hostname,
    "server.port": Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    "gen_ai.system": "a2a",
    "gen_ai.operation.name": input.method,
    "gen_ai.agent.id": input.actorId,
    "gen_ai.agent.name": input.actorId,
  };
  if (input.envelopeDid) attrs["a2a.envelope.from_did"] = input.envelopeDid;
  if (input.messageId) attrs["a2a.message.id"] = input.messageId;
  if (input.taskId) attrs["a2a.task.id"] = input.taskId;
  if (input.taskState) attrs["a2a.task.state"] = input.taskState;
  if (input.errorCode !== undefined && input.errorCode !== null) {
    attrs["a2a.error.code"] = input.errorCode;
  }
  if (input.errorReason) attrs["a2a.error.reason"] = input.errorReason;
  return attrs;
}
