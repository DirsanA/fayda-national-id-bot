import { renderCombinedCardBuffer, type CardTemplateId, type BotPhotoStyle } from "@/lib/telegram/card-renderer";
import { mapDemoCardToEthiopianIdData } from "@/lib/pdf-extractor/template-mapper";
import type { DemoCardData } from "@/lib/pdf-extractor/demo-card-data";
import { convertGregorianToEthiopian } from "@/lib/date-utils";

export async function renderExtractedCard(args: {
  demoData: DemoCardData;
  templateId: CardTemplateId;
  photoStyle: BotPhotoStyle;
}): Promise<Buffer> {
  const idData = mapDemoCardToEthiopianIdData(args.demoData);
  const now = new Date();
  const expiryDate = new Date(now);
  expiryDate.setFullYear(now.getFullYear() + 8);
  const formatGregorian = (date: Date) =>
    `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;

  if (!idData.dateOfIssueEth) idData.dateOfIssueEth = convertGregorianToEthiopian(now).formatted;
  if (!idData.dateOfIssueGreg) idData.dateOfIssueGreg = formatGregorian(now);
  if (!idData.dateOfExpiryEth) idData.dateOfExpiryEth = convertGregorianToEthiopian(expiryDate).formatted;
  if (!idData.dateOfExpiryGreg) idData.dateOfExpiryGreg = formatGregorian(expiryDate);

  return renderCombinedCardBuffer(idData, args.photoStyle, args.templateId);
}

