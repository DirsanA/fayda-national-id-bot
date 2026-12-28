import type { EthiopianIdData } from "@/types/id-card";
import { formatGregorianDate } from "@/lib/pdf/generate-landscape";
import { BarcodeDisplay } from "./BarcodeDisplay";

type LandscapeCardFrontProps = {
  data: EthiopianIdData;
  className?: string;
};

export function LandscapeCardFront({ data, className = "" }: LandscapeCardFrontProps) {
  const dobGreg = formatGregorianDate(data.dateOfBirthGreg);
  const expiryGreg = formatGregorianDate(data.dateOfExpiryGreg);

  return (
    <div
      className={`relative overflow-hidden rounded-xl border border-slate-300 shadow-md bg-[#D7F5ED] select-none ${className}`}
      style={{
        aspectRatio: "85.6 / 53.98",
        fontFamily: "'Noto Sans Ethiopic', 'Inter', system-ui, sans-serif",
      }}
      aria-label="Ethiopian Digital ID Card Front"
    >
      {/* 1. Authentic Template Background with fine guilloche, flag, emblem, star & labels */}
      <img
        src="/assets/card-front-template.png"
        alt="Ethiopian Digital ID Template"
        className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none"
        draggable={false}
      />

      {/* 2. Extracted Portrait Photo without background */}
      {data.photoUrl && (
        <div className="top-[21.6%] left-[7.2%] absolute rounded-lg w-[29.9%] h-[67.4%] overflow-hidden">
          <img
            src={data.photoUrl}
            alt={`Portrait of ${data.fullNameEnglish}`}
            className="w-full h-full object-cover"
          />
        </div>
      )}

      {/* 3. Dynamic Text Overlays directly on pristine background */}
      <div className="top-[28.0%] left-[41.3%] absolute flex flex-col space-y-[2.2%] w-[38%] leading-tight pointer-events-none">
        <div>
          <p className="font-extrabold text-[12.5px] text-slate-950 sm:text-[14px] leading-tight tracking-tight">
            {data.fullNameAmharic}
          </p>
          <p className="font-bold text-[11.5px] text-slate-900 sm:text-[13px] leading-tight tracking-tight">
            {data.fullNameEnglish}
          </p>
        </div>

        <div className="pt-[4.5%]">
          <p className="font-bold text-[11px] text-slate-900 sm:text-[12.5px] leading-tight">
            {data.dateOfBirthEth} <span className="font-normal text-slate-400">|</span> {dobGreg}
          </p>
        </div>

        <div className="pt-[4.0%]">
          <p className="font-bold text-[11px] text-slate-900 sm:text-[12.5px] leading-tight">
            {data.sexAmharic} <span className="font-normal text-slate-400">|</span> {data.sexEnglish}
          </p>
        </div>

        <div className="pt-[3.5%]">
          <p className="font-bold text-[11px] text-slate-900 sm:text-[12.5px] leading-tight">
            {data.dateOfExpiryEth} <span className="font-normal text-slate-400">|</span> {expiryGreg}
          </p>
        </div>
      </div>

      {/* 4. Extracted Barcode & FAN Number inside white container */}
      <div className="top-[77.7%] left-[45.1%] absolute w-[32.4%] h-[15.0%]">
        <BarcodeDisplay fanNumber={data.fanNumber} className="w-full h-full" />
      </div>

      {/* 5. Extracted Ghost Photo (positioned below Fayda watermark) */}
      {data.photoUrl && (
        <div className="top-[72.1%] left-[82.1%] absolute opacity-75 rounded-md w-[11.2%] h-[21.0%] overflow-hidden pointer-events-none">
          <img src={data.photoUrl} alt="Ghost portrait" className="w-full h-full object-cover" />
        </div>
      )}

      {/* 6. Dynamic Vertical Issue Date on Left Margin */}
      <div
        className="bottom-[6.5%] left-[3.6%] absolute font-bold text-[8.5px] sm:text-[10px] whitespace-nowrap -rotate-90 origin-bottom-left pointer-events-none select-none"
        style={{ letterSpacing: "0.02em" }}
      >
        <span className="text-[#C68932]">የተሰጠበት ቀን: </span>
        <span className="text-slate-900">{data.dateOfIssueEth}</span>
        <span className="text-[#C68932]">&nbsp;&nbsp;Date of Issue: </span>
        <span className="text-slate-900">{formatGregorianDate(data.dateOfIssueGreg)}</span>
      </div>
    </div>
  );
}
