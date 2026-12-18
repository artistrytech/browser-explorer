/** エディタのツールバーのアイコン (線画。色は文字色に合わせる) */

function Icon({ children, size = 15 }: { children: React.ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** 保存 (フロッピーディスク) */
export function SaveIcon() {
  return (
    <Icon>
      <path d="M2.5 3.5a1 1 0 0 1 1-1h7.6l2.4 2.4v7.6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1Z" />
      <path d="M5 2.5v3h5v-3M4.75 13.5V9.5h6.5v4" />
    </Icon>
  );
}

/** 再読込 (円を描く矢印) */
export function ReloadIcon() {
  return (
    <Icon>
      <path d="M13.2 7.2A5.25 5.25 0 1 0 12 11.4" />
      <path d="M13.5 3v4.5H9" />
    </Icon>
  );
}

/** プレビュー (目) */
export function EyeIcon() {
  return (
    <Icon>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
    </Icon>
  );
}

/** 見出し一覧 (段下げした行) */
export function OutlineIcon() {
  return (
    <Icon>
      <path d="M2.5 4h11M5 8h8.5M5 12h8.5" />
    </Icon>
  );
}

/** 印刷 (プリンタ) */
export function PrintIcon() {
  return (
    <Icon>
      <path d="M4.5 5.5v-3h7v3" />
      <path d="M4.5 11.5h-2v-6h11v6h-2" />
      <path d="M4.5 9.5h7v4h-7Z" />
    </Icon>
  );
}

/** コピー (重ねた 2 枚の紙) */
export function CopyIcon() {
  return (
    <Icon>
      <path d="M5.5 5.5h7v8h-7Z" />
      <path d="M3.5 10.5v-8h7" />
    </Icon>
  );
}

/** 全画面 (四隅のかぎ) */
export function FullscreenIcon() {
  return (
    <Icon>
      <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
    </Icon>
  );
}
