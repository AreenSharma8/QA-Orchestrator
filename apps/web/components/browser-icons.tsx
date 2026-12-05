"use client";
import { useId } from "react";

/**
 * Small browser marks for the "checked in" pills: simplified glyphs drawn here in each browser's colours (not the
 * official artwork). Vector, square viewBox, fixed box: they never stretch or blur at any size or zoom.
 */
export type BrowserName = "Chromium" | "Firefox" | "WebKit" | "Chrome" | "Edge";

const C = 12, R = 11;
const pt = (deg: number, r = R) => `${(C + r * Math.cos((deg * Math.PI) / 180)).toFixed(3)} ${(C + r * Math.sin((deg * Math.PI) / 180)).toFixed(3)}`;
const sector = (a: number, b: number) => `M${C} ${C}L${pt(a)}A${R} ${R} 0 0 1 ${pt(b)}Z`;

/** Three 120° sectors, a white ring and a centre dot: Chrome in its four colours, Chromium in blues. */
function Tricolor({ top, right, left, centre }: { top: string; right: string; left: string; centre: string }) {
  return (<>
    <path d={sector(210, 330)} fill={top} /><path d={sector(330, 450)} fill={right} /><path d={sector(90, 210)} fill={left} />
    <circle cx={C} cy={C} r="5.2" fill="#fff" /><circle cx={C} cy={C} r="4" fill={centre} />
  </>);
}

export function BrowserIcon({ name, size = 16, className = "" }: { name: BrowserName; size?: number; className?: string }) {
  const id = useId().replace(/:/g, "");
  const svg = (children: React.ReactNode) => (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden focusable="false" className={`shrink-0 ${className}`} style={{ width: size, height: size }}>{children}</svg>
  );
  switch (name) {
    case "Chrome": return svg(<Tricolor top="#ea4335" right="#fbbc04" left="#34a853" centre="#4285f4" />);
    case "Chromium": return svg(<Tricolor top="#1a73e8" right="#8ab4f8" left="#4285f4" centre="#1558b0" />);
    case "Edge": return svg(<>
      <defs><linearGradient id={`e${id}`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#0c59a4" /><stop offset=".55" stopColor="#1fa2e0" /><stop offset="1" stopColor="#3ccd7a" /></linearGradient></defs>
      <circle cx={C} cy={C} r={R} fill={`url(#e${id})`} />
      <path d="M6.2 14.6c0-3.8 3-6.4 6.3-6.4 3 0 5.3 1.9 5.3 4.4 0 1.7-1.3 2.8-3 2.8-1.5 0-2.6-.8-2.6-2.1" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
    </>);
    case "Firefox": return svg(<>
      <defs>
        <radialGradient id={`f${id}`} cx=".75" cy=".2" r="1"><stop offset="0" stopColor="#ffde67" /><stop offset=".45" stopColor="#ff7139" /><stop offset="1" stopColor="#e31587" /></radialGradient>
        <radialGradient id={`g${id}`} cx=".4" cy=".35" r=".8"><stop offset="0" stopColor="#9059ff" /><stop offset="1" stopColor="#321c64" /></radialGradient>
      </defs>
      <circle cx={C} cy={C} r={R} fill={`url(#f${id})`} />
      <circle cx="13" cy="12.6" r="5.6" fill={`url(#g${id})`} />
      <path d="M3.6 9.2C5 5 8.6 2.6 12.6 2.8c-2.3 1.2-3.4 3-3.4 4.9 1.6-1.2 3.9-1.1 5.3.1-3-.2-5.7 2.2-5.7 5.2 0 3 2.4 5.5 5.6 5.7-4.6 1.4-9.6-1.5-10.7-6.3-.2-.9-.2-2.1-.1-3.2z" fill={`url(#f${id})`} />
    </>);
    case "WebKit": return svg(<>
      <defs><linearGradient id={`w${id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#5ac8fa" /><stop offset="1" stopColor="#1572e8" /></linearGradient></defs>
      <circle cx={C} cy={C} r={R} fill={`url(#w${id})`} />
      <circle cx={C} cy={C} r="8.6" fill="none" stroke="#fff" strokeOpacity=".55" strokeWidth=".8" strokeDasharray=".6 1.65" />
      <path d="M12 12L17.4 6.6 13.3 13.3Z" fill="#ff3b30" /><path d="M12 12L6.6 17.4 10.7 10.7Z" fill="#fff" />
      <circle cx={C} cy={C} r=".9" fill="#fff" />
    </>);
  }
}
