import path from "path";
import fs from "fs";
import { createCanvas, loadImage, GlobalFonts, type Canvas } from "@napi-rs/canvas";
import type { DemoCardData, DemoCardField } from "./demo-card-data";
import { buildGeneratedQrPayload, generateQrCodeBuffer } from "../qr/generator";
import type { CardPhotoStyle } from "../../types/id-card";

// Register Ethiopic font matching existing lib/telegram/card-renderer.ts
try {
  const fontPath = path.join(process.cwd(), "public", "fonts", "NotoSansEthiopic.ttf");
  if (fs.existsSync(fontPath)) {
    GlobalFonts.registerFromPath(fontPath, "NotoSansEthiopic");
  }
} catch (e) {
  console.warn("[DemoCardRenderer] Failed to register Ethiopic font:", e);
}

// Match existing ID card proportions (1011 x 638 per panel)
const CARD_W = 1011;
const CARD_H = 638;
const OUTER_PAD = 32;
const GAP = 30;
const COMBINED_W = CARD_W * 2 + GAP + OUTER_PAD * 2;
const COMBINED_H = CARD_H + OUTER_PAD * 2 + 48;

const ETHIOPIC_RUN_RE = /([\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]+)/g;

function drawRoundedRect(
  ctx: any,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function measureMixedWidth(ctx: any, text: string, size: number, bold: boolean): number {
  const segments = text.split(ETHIOPIC_RUN_RE).filter(Boolean);
  let total = 0;
  for (const seg of segments) {
    const isEth = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]/.test(seg);
    const weight = bold ? "bold " : "";
    ctx.font = isEth
      ? `${weight}${size}px NotoSansEthiopic, Arial, sans-serif`
      : `${weight}${size}px Arial, sans-serif`;
    total += ctx.measureText(seg).width;
  }
  return total;
}

function drawMixedText(
  ctx: any,
  text: string,
  x: number,
  y: number,
  size: number,
  options: {
    color?: string;
    bold?: boolean;
    maxWidth?: number;
    align?: "left" | "center" | "right";
  } = {}
): number {
  if (!text) return 0;
  const { color = "#0f172a", bold = false, maxWidth, align = "left" } = options;

  // Auto-shrink font slightly if text exceeds maxWidth
  let effSize = size;
  if (maxWidth && maxWidth > 0) {
    while (effSize > 12 && measureMixedWidth(ctx, text, effSize, bold) > maxWidth) {
      effSize -= 1;
    }
  }

  let displayText = text;
  if (maxWidth && measureMixedWidth(ctx, displayText, effSize, bold) > maxWidth) {
    while (displayText.length > 3 && measureMixedWidth(ctx, `${displayText}...`, effSize, bold) > maxWidth) {
      displayText = displayText.slice(0, -1);
    }
    displayText = `${displayText.trimEnd()}...`;
  }

  const segments = displayText.split(ETHIOPIC_RUN_RE).filter(Boolean);
  const totalWidth = measureMixedWidth(ctx, displayText, effSize, bold);
  let currX = align === "center" ? x - totalWidth / 2 : align === "right" ? x - totalWidth : x;

  ctx.save();
  ctx.textAlign = "left";
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineJoin = "round";

  for (const seg of segments) {
    const isEth = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]/.test(seg);
    const weight = bold ? "bold " : "";
    ctx.font = isEth
      ? `${weight}${effSize}px NotoSansEthiopic, Arial, sans-serif`
      : `${weight}${effSize}px Arial, sans-serif`;

    if (isEth && bold) {
      ctx.lineWidth = Math.max(0.35, Number((effSize * 0.022).toFixed(2)));
      ctx.strokeText(seg, currX, y);
    }
    ctx.fillText(seg, currX, y);
    currX += ctx.measureText(seg).width;
  }

  ctx.restore();
  return totalWidth;
}

function drawSampleWatermark(ctx: any, x: number, y: number, w: number, h: number) {
  ctx.save();
  drawRoundedRect(ctx, x, y, w, h, 24);
  ctx.clip();

  ctx.translate(x + w / 2, y + h / 2);
  ctx.rotate(-Math.PI / 9);
  ctx.font = "bold 46px Arial, sans-serif";
  ctx.fillStyle = "rgba(180, 83, 9, 0.09)";
  ctx.textAlign = "center";

  for (let row = -260; row <= 260; row += 160) {
    ctx.fillText("SAMPLE / DEMO  •  NOT AN OFFICIAL ID", 0, row);
  }
  ctx.restore();
}

function statusPillColor(status: DemoCardField["status"]): { text: string; bg: string; label?: string } {
  switch (status) {
    case "conflicting_values":
      return { text: "#92400e", bg: "#fef3c7", label: "CONFLICT" };
    case "needs_review":
      return { text: "#1e40af", bg: "#dbeafe", label: "REVIEW" };
    case "user_corrected":
      return { text: "#065f46", bg: "#d1fae5", label: "EDITED" };
    case "not_found":
      return { text: "#64748b", bg: "#f1f5f9" };
    default:
      return { text: "#0f172a", bg: "transparent" };
  }
}

function drawFieldRow(
  ctx: any,
  field: DemoCardField,
  x: number,
  y: number,
  maxWidth: number,
  valueSize = 24
) {
  // Label
  drawMixedText(ctx, field.label.toUpperCase(), x, y, 14, {
    color: "#64748b",
    bold: true,
    maxWidth: maxWidth - 95,
  });

  // Optional status pill aligned right of label
  const st = statusPillColor(field.status);
  if (st.label) {
    const pillW = st.label.length * 9 + 18;
    const pillX = x + maxWidth - pillW;
    ctx.save();
    ctx.fillStyle = st.bg;
    drawRoundedRect(ctx, pillX, y - 15, pillW, 20, 6);
    ctx.fill();
    ctx.restore();
    drawMixedText(ctx, st.label, pillX + pillW / 2, y, 11, {
      color: st.text,
      bold: true,
      align: "center",
    });
  }

  // Value
  const valColor =
    field.status === "not_found"
      ? "#94a3b8"
      : field.status === "conflicting_values"
      ? "#b45309"
      : "#0f172a";

  drawMixedText(ctx, field.displayValue, x, y + 29, valueSize, {
    color: valColor,
    bold: field.status !== "not_found",
    maxWidth,
  });

  // Subtle divider line
  ctx.save();
  ctx.strokeStyle = "#e2e8f0";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, y + 40);
  ctx.lineTo(x + maxWidth, y + 40);
  ctx.stroke();
  ctx.restore();
}

function drawPanelFrame(ctx: any, x: number, y: number, title: string, subtitle: string) {
  // Card shadow
  ctx.save();
  ctx.shadowColor = "rgba(15, 23, 42, 0.14)";
  ctx.shadowBlur = 22;
  ctx.shadowOffsetY = 8;
  ctx.fillStyle = "#ffffff";
  drawRoundedRect(ctx, x, y, CARD_W, CARD_H, 24);
  ctx.fill();
  ctx.restore();

  // Subtle border
  ctx.save();
  ctx.strokeStyle = "#cbd5e1";
  ctx.lineWidth = 2;
  drawRoundedRect(ctx, x, y, CARD_W, CARD_H, 24);
  ctx.stroke();
  ctx.restore();

  // Top header bar (distinct slate/teal — NOT official government colors/emblems)
  ctx.save();
  drawRoundedRect(ctx, x, y, CARD_W, CARD_H, 24);
  ctx.clip();
  const grad = ctx.createLinearGradient(x, y, x + CARD_W, y);
  grad.addColorStop(0, "#0f172a");
  grad.addColorStop(1, "#0f766e");
  ctx.fillStyle = grad;
  ctx.fillRect(x, y, CARD_W, 84);
  ctx.restore();

  drawMixedText(ctx, title, x + 36, y + 38, 25, {
    color: "#ffffff",
    bold: true,
    maxWidth: 640,
  });
  drawMixedText(ctx, subtitle, x + 36, y + 66, 15, {
    color: "#cbd5e1",
    maxWidth: 640,
  });

  // Prominent SAMPLE / DEMO badge
  ctx.save();
  ctx.fillStyle = "#f59e0b";
  drawRoundedRect(ctx, x + CARD_W - 256, y + 22, 220, 40, 10);
  ctx.fill();
  ctx.restore();
  drawMixedText(ctx, "SAMPLE / DEMO", x + CARD_W - 146, y + 49, 18, {
    color: "#0f172a",
    bold: true,
    align: "center",
  });

  // Diagonal watermark overlay
  drawSampleWatermark(ctx, x, y, CARD_W, CARD_H);
}

function convertPhotoToGrayscale(image: any): Canvas {
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < imageData.data.length; i += 4) {
    const gray = Math.round(
      0.299 * imageData.data[i] +
      0.587 * imageData.data[i + 1] +
      0.114 * imageData.data[i + 2]
    );
    imageData.data[i] = gray;
    imageData.data[i + 1] = gray;
    imageData.data[i + 2] = gray;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

/**
 * Renders a crisp side-by-side SAMPLE/DEMO information card preview PNG Buffer
 * using the extracted PDF data and photo, with a newly generated QR code.
 *
 * Strictly separate from official ID templates and clearly watermarked as SAMPLE/DEMO.
 */
export async function renderDemoCardPreviewBuffer(
  data: DemoCardData,
  photoStyle: CardPhotoStyle = "color"
): Promise<Buffer> {
  const canvas = createCanvas(COMBINED_W, COMBINED_H);
  const ctx = canvas.getContext("2d");

  // Clean light canvas background
  ctx.fillStyle = "#e2e8f0";
  ctx.fillRect(0, 0, COMBINED_W, COMBINED_H);

  const frontX = OUTER_PAD;
  const backX = OUTER_PAD + CARD_W + GAP;
  const cardY = OUTER_PAD;

  // ===================== FRONT PANEL =====================
  drawPanelFrame(
    ctx,
    frontX,
    cardY,
    "PDF EXTRACTED SUMMARY  •  FRONT",
    "Extracted Personal Information Preview (Not an Official ID)"
  );

  // Portrait Photo box on left
  const photoX = frontX + 38;
  const photoY = cardY + 118;
  const photoW = 248;
  const photoH = 310;

  ctx.save();
  ctx.fillStyle = "#f1f5f9";
  drawRoundedRect(ctx, photoX, photoY, photoW, photoH, 16);
  ctx.fill();
  ctx.strokeStyle = "#94a3b8";
  ctx.lineWidth = 2;
  ctx.stroke();

  if (data.photoBuffer) {
    try {
      const img = await loadImage(data.photoBuffer);
      const photo = photoStyle === "bw" ? convertPhotoToGrayscale(img) : img;
      ctx.save();
      drawRoundedRect(ctx, photoX + 2, photoY + 2, photoW - 4, photoH - 4, 14);
      ctx.clip();
      const scale = Math.max((photoW - 4) / photo.width, (photoH - 4) / photo.height);
      const dw = photo.width * scale;
      const dh = photo.height * scale;
      ctx.drawImage(photo, photoX + (photoW - dw) / 2, photoY + (photoH - dh) / 2, dw, dh);
      ctx.restore();
    } catch {
      drawMixedText(ctx, "No Photo", photoX + photoW / 2, photoY + photoH / 2, 18, {
        color: "#64748b",
        align: "center",
      });
    }
  } else {
    drawMixedText(ctx, "Photo", photoX + photoW / 2, photoY + photoH / 2 - 8, 18, {
      color: "#64748b",
      bold: true,
      align: "center",
    });
    drawMixedText(ctx, "Not Found", photoX + photoW / 2, photoY + photoH / 2 + 18, 15, {
      color: "#94a3b8",
      align: "center",
    });
  }
  ctx.restore();

  // ID / FCN & FIN badges under portrait photo
  drawFieldRow(ctx, data.identification_number, photoX, photoY + photoH + 34, photoW, 20);
  drawFieldRow(ctx, data.fin_number, photoX, photoY + photoH + 98, photoW, 20);

  // Personal Information fields on right side of Front Panel
  const rightX = photoX + photoW + 40;
  const rightW = CARD_W - (photoW + 116);

  drawFieldRow(ctx, data.full_name, rightX, cardY + 132, rightW, 27);
  drawFieldRow(ctx, data.date_of_birth, rightX, cardY + 210, rightW, 24);
  drawFieldRow(ctx, data.gender, rightX, cardY + 288, rightW, 24);
  drawFieldRow(ctx, data.nationality, rightX, cardY + 366, rightW, 24);
  drawFieldRow(ctx, data.phone_number, rightX, cardY + 444, rightW, 24);
  drawFieldRow(ctx, data.date_of_expiry, rightX, cardY + 522, rightW, 22);

  // Extraction metadata tag at bottom right of front card
  drawMixedText(
    ctx,
    `Language: ${data.documentLanguage}  •  Pages: ${data.pagesProcessed}${data.ocrPagesCount > 0 ? ` (${data.ocrPagesCount} OCR)` : ""}`,
    frontX + 38,
    cardY + CARD_H - 22,
    13,
    { color: "#64748b", maxWidth: CARD_W - 76 }
  );

  // ===================== BACK PANEL =====================
  drawPanelFrame(
    ctx,
    backX,
    cardY,
    "PDF EXTRACTED SUMMARY  •  BACK",
    "Extracted Address, New QR & Quality Report (Not an Official ID)"
  );

  // Address fields on left side of Back Panel
  const addrX = backX + 38;
  const addrW = 590;

  drawFieldRow(ctx, data.region, addrX, cardY + 132, addrW, 23);
  drawFieldRow(ctx, data.zone, addrX, cardY + 202, addrW, 23);
  drawFieldRow(ctx, data.subcity, addrX, cardY + 272, addrW, 23);
  drawFieldRow(ctx, data.woreda, addrX, cardY + 342, addrW, 23);
  drawFieldRow(ctx, data.kebele, addrX, cardY + 412, addrW, 23);
  drawFieldRow(ctx, data.other_address, addrX, cardY + 482, addrW, 21);

  // QR Code box on right side of Back Panel
  const qrSize = 270;
  const qrX = backX + CARD_W - qrSize - 48;
  const qrY = cardY + 126;

  ctx.save();
  ctx.fillStyle = "#f8fafc";
  drawRoundedRect(ctx, qrX, qrY, qrSize, qrSize, 16);
  ctx.fill();
  ctx.strokeStyle = "#94a3b8";
  ctx.lineWidth = 2;
  ctx.stroke();

  const generatedQr = await generateQrCodeBuffer(
    buildGeneratedQrPayload({
      fullNameEnglish: data.full_name.displayValue,
      fanNumber: data.identification_number.displayValue,
      finNumber: data.fin_number.displayValue,
      dateOfBirthEth: data.date_of_birth.displayValue,
      phoneNumber: data.phone_number.displayValue,
    })
  );
  const qrImg = await loadImage(generatedQr);
  ctx.drawImage(qrImg, qrX + 10, qrY + 10, qrSize - 20, qrSize - 20);
  ctx.restore();

  drawMixedText(ctx, "Generated QR Preview", qrX + qrSize / 2, qrY + qrSize + 24, 14, {
    color: "#475569",
    bold: true,
    align: "center",
  });

  // Compact Quality Summary box under QR
  const qBoxY = qrY + qrSize + 44;
  ctx.save();
  ctx.fillStyle = data.conflictingCount > 0 ? "#fffbeb" : "#f0fdf4";
  drawRoundedRect(ctx, qrX, qBoxY, qrSize, 112, 12);
  ctx.fill();
  ctx.strokeStyle = data.conflictingCount > 0 ? "#f59e0b" : "#86efac";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();

  drawMixedText(ctx, "EXTRACTION QUALITY", qrX + 16, qBoxY + 26, 13, {
    color: "#0f172a",
    bold: true,
  });
  drawMixedText(ctx, `Fields Found: ${data.totalFieldsFound}`, qrX + 16, qBoxY + 50, 14, {
    color: "#334155",
  });
  drawMixedText(
    ctx,
    `Conflicts: ${data.conflictingCount}  •  Review: ${data.needsReviewCount}`,
    qrX + 16,
    qBoxY + 73,
    14,
    { color: data.conflictingCount > 0 ? "#b45309" : "#15803d", bold: data.conflictingCount > 0 }
  );
  drawMixedText(ctx, `Missing Fields: ${data.missingCount}`, qrX + 16, qBoxY + 96, 14, {
    color: "#64748b",
  });

  // Bottom disclaimer bar across combined preview
  drawMixedText(
    ctx,
    "SAMPLE / DEMO PREVIEW — Generated automatically from an uploaded PDF for review only. Not an official government credential.",
    COMBINED_W / 2,
    COMBINED_H - 18,
    16,
    { color: "#475569", bold: true, align: "center", maxWidth: COMBINED_W - 60 }
  );

  const outputCanvas = photoStyle === "bw" ? convertPhotoToGrayscale(canvas) : canvas;
  return outputCanvas.toBuffer("image/png");
}
