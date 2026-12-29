export function formatGregorianDate(dateStr: string): string {
  if (!dateStr) return "";
  if (/[a-zA-Z]/.test(dateStr)) return dateStr;

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const dmy = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmy) {
    const day = dmy[1].padStart(2, "0");
    const monthIdx = parseInt(dmy[2], 10) - 1;
    const year = dmy[3];
    if (monthIdx >= 0 && monthIdx < 12) {
      return `${day}/${MONTHS[monthIdx]}/${year}`;
    }
  }

  const ymd = dateStr.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (ymd) {
    const year = ymd[1];
    const monthIdx = parseInt(ymd[2], 10) - 1;
    const day = ymd[3].padStart(2, "0");
    if (monthIdx >= 0 && monthIdx < 12) {
      return `${year}/${MONTHS[monthIdx]}/${day}`;
    }
  }

  return dateStr;
}

export function convertGregorianToEthiopian(date: Date = new Date()): { year: number; month: number; day: number; formatted: string } {
  const gYear = date.getFullYear();
  const gMonth = date.getMonth() + 1;
  const gDay = date.getDate();

  const a = Math.floor((14 - gMonth) / 12);
  const y = gYear + 4800 - a;
  const m = gMonth + 12 * a - 3;
  const jdn = gDay + Math.floor((153 * m + 2) / 5) + 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) - 32045;

  const ethJdnOffset = 1723856;
  const r = (jdn - ethJdnOffset) % 1461;
  const n = (r % 365) + 365 * Math.floor(r / 1460);
  const ethYear = 4 * Math.floor((jdn - ethJdnOffset) / 1461) + Math.floor(r / 365) - Math.floor(r / 1460);
  const ethMonth = Math.floor(n / 30) + 1;
  const ethDay = (n % 30) + 1;

  const mm = String(ethMonth).padStart(2, "0");
  const dd = String(ethDay).padStart(2, "0");
  return { year: ethYear, month: ethMonth, day: ethDay, formatted: `${ethYear}/${mm}/${dd}` };
}
