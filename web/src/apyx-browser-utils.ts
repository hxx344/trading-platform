// 浏览器端剪贴板与 JSON 文件读写工具（仅在 web/tsconfig.json 下编译，零外部依赖）。

export async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback below */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'visually-hidden';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

export function downloadJsonFile(filename: string, content: string): boolean {
  try {
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.className = 'visually-hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    return true;
  } catch { return false; }
}

export async function readProfileJsonFile(
  file: File | null | undefined,
  onApply: (content: string) => void,
  onError: (message: string) => void,
): Promise<void> {
  if (!file) return;
  if (file.size > 64 * 1024) { onError('profile.json 文件过大（上限 64 KB）'); return; }
  try { onApply(await file.text()); } catch { onError('读取本地 profile.json 文件失败'); }
}
