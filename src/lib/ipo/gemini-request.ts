import {
  IPO_FULL_DOCUMENT_PROMPT_VERSION,
  IPO_FULL_PDF_INPUT_MODE,
  IPO_FULL_PDF_MAX_PAGES,
  IPO_FULL_PDF_SYSTEM_INSTRUCTION,
  type IpoResearchInput,
} from "./schema";

// Official Gemini inline-document guidance allows up to 50 MB for PDFs and a
// 100 MB request payload, while proxy/CLI guidance notes a 20 MB encoded body.
// Keep a conservative serialized UTF-8 request cap below both.
export const GEMINI_IPO_REQUEST_MAX_BYTES = 20 * 1024 * 1024;

function ipoFullGeminiResponseSchema() {
  const section = (minimumIds: number, maxIds = 6) => ({
    type: "OBJECT",
    properties: {
      text: { type: "STRING" },
      evidenceIds: {
        type: "ARRAY",
        items: { type: "STRING" },
        ...(minimumIds > 0 ? { minItems: minimumIds } : {}),
        maxItems: maxIds,
      },
    },
    required: ["text", "evidenceIds"],
  });
  return {
    type: "OBJECT",
    properties: {
      reviewPriority: { type: "STRING", enum: ["WORTH_A_CLOSER_LOOK", "WATCH", "LOW_PRIORITY"] },
      summary: section(1),
      performance: section(1),
      financialMetrics: {
        type: "ARRAY",
        minItems: 1,
        maxItems: 30,
        items: {
          type: "OBJECT",
          properties: {
            label: { type: "STRING" },
            value: { type: "STRING" },
            period: { type: "STRING" },
            evidenceIds: { type: "ARRAY", items: { type: "STRING" }, minItems: 1, maxItems: 4 },
          },
          required: ["label", "value", "period", "evidenceIds"],
        },
      },
      useOfProceeds: section(1),
      valuation: section(0),
      risks: { type: "ARRAY", items: section(1, 5), minItems: 1, maxItems: 8 },
      uncertainties: { type: "ARRAY", items: { type: "STRING" }, minItems: 1, maxItems: 6 },
    },
    required: ["reviewPriority", "summary", "performance", "financialMetrics", "useOfProceeds", "valuation", "risks", "uncertainties"],
  };
}

export function buildGeminiIpoRequestBody(input: IpoResearchInput, pdfBytes: Uint8Array) {
  if (input.inputMode !== IPO_FULL_PDF_INPUT_MODE || input.promptVersion !== IPO_FULL_DOCUMENT_PROMPT_VERSION) {
    throw new Error("invalid IPO full-document input mode");
  }
  if (!Number.isInteger(input.pageCount) || input.pageCount < 1 || input.pageCount > IPO_FULL_PDF_MAX_PAGES) {
    throw new Error("invalid IPO page count");
  }
  return {
    systemInstruction: { parts: [{ text: IPO_FULL_PDF_SYSTEM_INSTRUCTION }] },
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType: "application/pdf", data: Buffer.from(pdfBytes).toString("base64") } },
        { text: JSON.stringify(input) },
      ],
    }],
    generationConfig: {
      temperature: 0.1, maxOutputTokens: 16384, responseMimeType: "application/json",
      responseSchema: ipoFullGeminiResponseSchema(),
    },
  };
}

export function serializeGeminiIpoRequestBody(input: IpoResearchInput, pdfBytes: Uint8Array): string {
  return JSON.stringify(buildGeminiIpoRequestBody(input, pdfBytes));
}

export function geminiIpoRequestBodyBytes(input: IpoResearchInput, pdfBytes: Uint8Array): number {
  return Buffer.byteLength(serializeGeminiIpoRequestBody(input, pdfBytes), "utf8");
}
