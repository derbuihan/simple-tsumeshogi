// 設定画面の HTML。関係のある項目を角丸の枠にまとめ、1項目1行で並べる（姉妹アプリ simple-eigo と同じ形）。
// 値は name 付きの input に持たせ、app.ts が「保存」で読み取る。
import type { EvalVariant } from '../engine/EngineClient';
import { PROBLEM_LENGTHS } from '../problems/loader';
import { ORDER_LABELS, type QuestionOrder, type Settings } from '../settings';

/** 線アイコン。太さと角の丸めを揃える */
const ICONS = {
  close: 'M6 6l12 12M18 6 6 18',
  chevron: 'm9 5.5 6.5 6.5L9 18.5',
  moves: 'M10 6h10M10 12h10M10 18h10M4 6h2M4 12h2M4 18h2',
  order: 'M7.5 4.5v15M4 16l3.5 3.5L11 16M16.5 19.5v-15M13 8l3.5-3.5L20 8',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.500 12 18.500 2.500 12 2.500 12ZM12 14.700a2.700 2.700 0 1 0 0-5.400 2.700 2.700 0 0 0 0 5.400Z',
  speaker: 'M4 9.500h3.500L12 5.500v13l-4.500-4H4ZM15.500 9a4.200 4.200 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11',
  ghost: 'M5 20.500V11a7 7 0 0 1 14 0v9.500l-2.300-1.800-2.400 1.800-2.300-1.800-2.300 1.800-2.400-1.800ZM9.500 10.500v1M14.500 10.500v1',
  chip: 'M7 7h10v10H7ZM10 3.500V7M14 3.500V7M10 17v3.500M14 17v3.500M3.500 10H7M3.500 14H7M17 10h3.500M17 14h3.500',
  record: 'M5 20V11M12 20V4M19 20v-6',
  cloud: 'M7 18.5a4.5 4.5 0 0 1-.4-9 5.8 5.8 0 0 1 11.2 1.6 3.7 3.7 0 0 1-.8 7.4Z',
  cloudOff: 'M7 18.5a4.5 4.5 0 0 1-.4-9 5.8 5.8 0 0 1 11.2 1.6 3.7 3.7 0 0 1-.8 7.4ZM4 3.5l16 17',
  key: 'M8 19.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM11 12.5l8.500-8.500M16 7.500l3 3M13.500 10l2 2',
  devices: 'M3.500 5.500h12v9h-12ZM3 18.500h9M15.500 9.500h5v10h-5Z',
  copy: 'M9 9h10v11H9ZM5 15V4h10',
  sync: 'M19.500 9a8 8 0 0 0-14.700 1M4.500 15a8 8 0 0 0 14.700-1M19.800 4.500v4.700h-4.700M4.200 19.500v-4.700h4.700',
};

export const icon = (name: keyof typeof ICONS, size = 20) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[name]}"/></svg>`;

const orderLabel = (o: QuestionOrder) => `${ORDER_LABELS[o]}${o === 'untried' ? '（おすすめ）' : ''}`;

const VARIANTS: Record<EvalVariant, { short: string; label: string }> = {
  mini: { short: 'mini', label: 'つようら王11mini（標準）' },
  micro: { short: 'micro', label: 'つようら王11micro（軽量）' },
};

/** 行の中身（アイコン、項目名と補足1行） */
export const lead = (name: keyof typeof ICONS, title: string, hint: string, hintName = '') =>
  `<span class="set-icon">${icon(name)}</span>
   <span class="set-text"><span class="set-title">${title}</span><span class="set-hint"${hintName ? ` data-hint="${hintName}"` : ''}>${hint}</span></span>`;

const group = (title: string, rows: string) =>
  `<section class="set-group"><h3>${title}</h3><div class="set-card">${rows}</div></section>`;

const switchRow = (name: string, checked: boolean, iconName: keyof typeof ICONS, title: string, hint: string) =>
  `<label class="set-row">${lead(iconName, title, hint)}
     <input type="checkbox" role="switch" class="set-switch" name="${name}"${checked ? ' checked' : ''} aria-label="${title}">
   </label>`;

export function settingsDialogHtml(s: Settings, stats: { tried: number; solved: number }): string {
  const lengths = PROBLEM_LENGTHS.map(
    (n) => `<label class="set-pick"><input type="checkbox" name="length" value="${n}"${s.lengths.includes(n) ? ' checked' : ''}><span>${n}手詰</span></label>`,
  ).join('');
  const orders = (Object.keys(ORDER_LABELS) as QuestionOrder[])
    .map((o) => `<label class="set-option"><input type="radio" name="order" value="${o}"${s.order === o ? ' checked' : ''}><span>${orderLabel(o)}</span></label>`)
    .join('');
  const variants = (Object.keys(VARIANTS) as EvalVariant[])
    .map(
      (v) => `<label class="set-pick"><input type="radio" name="variant" value="${v}" aria-label="${VARIANTS[v].label}"${s.variant === v ? ' checked' : ''}><span>${VARIANTS[v].short}</span></label>`,
    )
    .join('');
  return `<form class="dialog settings" role="dialog" aria-modal="true" tabindex="-1" aria-label="出題設定" onsubmit="return false">
      <header class="set-header">
        <h2>出題設定</h2>
        <button type="button" class="set-close" data-action="settings-cancel" aria-label="閉じる">${icon('close', 22)}</button>
      </header>
      <div class="set-body">
        ${group(
          '出題',
          `<div class="set-row set-row--wrap">${lead('moves', '出題する手数', '複数選べます')}
             <div class="set-seg set-seg--wide" role="group" aria-label="出題する手数">${lengths}</div>
           </div>
           <details>
             <summary class="set-row">${lead('order', '出題順序', orderLabel(s.order), 'order')}<span class="set-chevron">${icon('chevron', 18)}</span></summary>
             <div class="set-options" role="radiogroup" aria-label="出題順序">${orders}</div>
           </details>`,
        )}
        ${group(
          '表示と音',
          switchRow('showLength', s.showLength, 'eye', '詰み手数の表示', '解答中にも表示する') +
            switchRow('sound', s.sound, 'speaker', '効果音', '駒音などを鳴らす') +
            switchRow('ghost', s.ghost, 'ghost', '幽霊', '盤の裏に出す'),
        )}
        ${group(
          'エンジン',
          `<div class="set-row">${lead('chip', '評価関数', VARIANTS[s.variant].label, 'variant')}
             <div class="set-seg" role="radiogroup" aria-label="評価関数">${variants}</div>
           </div>`,
        )}
        ${group('記録', `<div class="set-row">${lead('record', 'これまでの記録', `挑戦済み ${stats.tried}問 ・ 自力で正解 ${stats.solved}問`)}</div>`)}
        <tsume-sync></tsume-sync>
      </div>
      <footer class="set-footer">
        <p class="notice settings-error" role="alert"></p>
        <button type="button" class="btn primary" data-action="settings-save">保存</button>
      </footer>
    </form>`;
}

/** 選び直したら、行の補足に今の値を出す */
export function updateSettingsHint(input: HTMLInputElement): void {
  const form = input.closest('form.settings');
  if (!form) return;
  const hint = form.querySelector(`[data-hint="${input.name}"]`);
  if (!hint) return;
  hint.textContent = input.name === 'order' ? orderLabel(input.value as QuestionOrder) : VARIANTS[input.value as EvalVariant].label;
}
