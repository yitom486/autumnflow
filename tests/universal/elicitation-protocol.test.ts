// @vitest-environment node
import { describe, expect, it } from "vitest";
import type * as acp from "@agentclientprotocol/sdk";
import {
  elicitationCapabilities,
  elicitationUrl,
  isElicitationResponse,
  supportedElicitation,
  validateElicitationContent,
} from "../../shared/elicitation";

const form: acp.CreateElicitationRequest = {
  mode: "form",
  sessionId: "session-1",
  toolCallId: "tool-1",
  message: "Choose",
  requestedSchema: {
    type: "object",
    properties: {
      arbitraryName: {
        type: "string",
        oneOf: [
          { const: "a", title: "A" },
          { const: "b", title: "B" },
        ],
      },
      count: { type: "integer", minimum: 1, maximum: 8 },
    },
    required: ["arbitraryName", "count"],
  },
};

const urlReq: acp.CreateElicitationRequest = {
  mode: "url",
  requestId: 42,
  message: "Authorize",
  elicitationId: "opaque-agent-id",
  url: "https://example.org/authorize",
};

describe("official ACP SDK elicitation schema & validation", () => {
  it("accepts valid HTTPS / loopback HTTP URLs and rejects unsafe schemes or embedded credentials", () => {
    expect(elicitationUrl("https://example.org/authorize").hostname).toBe("example.org");
    expect(elicitationUrl("http://127.0.0.1:8080/cb").hostname).toBe("127.0.0.1");
    expect(() => elicitationUrl("javascript:alert(1)")).toThrow();
    expect(() => elicitationUrl("https://user:pass@example.org/auth")).toThrow();
    expect(supportedElicitation(urlReq)).toBe(true);
    expect(supportedElicitation({ ...urlReq, url: "javascript:alert(1)" })).toBe(false);
  });

  it("validates response shapes cleanly", () => {
    expect(isElicitationResponse({ action: "accept", content: { arbitraryName: "a" } })).toBe(true);
    expect(isElicitationResponse({ action: "decline" })).toBe(true);
    expect(isElicitationResponse({ action: "cancel" })).toBe(true);
    expect(isElicitationResponse({ action: "invented" })).toBe(false);
  });

  it("supports every standard primitive and titled multiselect, without provider field names", () => {
    const schema: acp.ElicitationSchema = {
      properties: {
        text: { type: "string", minLength: 2, pattern: "^[a-z]+$" },
        email: { type: "string", format: "email" },
        decimal: { type: "number", maximum: 2 },
        bool: { type: "boolean" },
        array: {
          type: "array",
          items: {
            anyOf: [
              { const: "x", title: "X" },
              { const: "y", title: "Y" },
            ],
          },
          minItems: 1,
          maxItems: 2,
        },
      },
    };
    expect(supportedElicitation({ ...form, requestedSchema: schema })).toBe(true);
    expect(elicitationCapabilities).toEqual({ form: {}, url: {} });
    expect(
      validateElicitationContent(schema, {
        text: "ok",
        email: "a@b.co",
        decimal: 1.5,
        bool: false,
        array: ["x"],
      }),
    ).toEqual({});
    expect(
      Object.keys(
        validateElicitationContent(schema, {
          text: "1",
          email: "bad",
          decimal: 3,
          bool: "false" as unknown as boolean,
          array: ["x", "x"],
          extra: true,
        }),
      ),
    ).toHaveLength(6);
  });
});
