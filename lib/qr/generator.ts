import QRCode from "qrcode";
import type { EthiopianIdData } from "@/types/id-card";

/** Marker used by PDF extraction to reserve the QR area without copying the uploaded QR. */
export const QR_CODE_PLACEHOLDER = "{{QR_CODE_PLACEHOLDER}}";

type GeneratedQrFields = Pick<
  EthiopianIdData,
  | "fullNameAmharic"
  | "fullNameEnglish"
  | "fanNumber"
  | "finNumber"
  | "serialNumber"
  | "dateOfBirthEth"
  | "dateOfBirthGreg"
  | "phoneNumber"
>;

/**
 * Builds fresh application-owned QR content. It deliberately does not accept or
 * inspect the source PDF QR image/data.
 */
export function buildGeneratedQrPayload(data: Partial<GeneratedQrFields>): string {
  return JSON.stringify({
    schema: "national_idBot.qr.v1",
    marker: QR_CODE_PLACEHOLDER,
    generatedAt: new Date().toISOString(),
    fullNameAmharic: data.fullNameAmharic || "",
    fullNameEnglish: data.fullNameEnglish || "",
    fanNumber: data.fanNumber || "",
    finNumber: data.finNumber || "",
    serialNumber: data.serialNumber || "",
    dateOfBirthEth: data.dateOfBirthEth || "",
    dateOfBirthGreg: data.dateOfBirthGreg || "",
    phoneNumber: data.phoneNumber || "",
  });
}

export function isQrCodePlaceholder(value?: string): boolean {
  return !value || value === QR_CODE_PLACEHOLDER;
}

export async function generateQrCodeDataUrl(payload: string): Promise<string> {
  return QRCode.toDataURL(payload, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 512,
    color: {
      dark: "#000000",
      light: "#FFFFFF",
    },
  });
}

export async function generateQrCodeBuffer(payload: string): Promise<Buffer> {
  const dataUrl = await generateQrCodeDataUrl(payload);
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Buffer.from(base64, "base64");
}
