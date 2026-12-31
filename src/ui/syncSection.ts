// 設定画面の「同期」。解答があればアプリが4文字のコードを自動で作る（src/history/store.ts）。
// ここでは保存の状態とコードを見せ、ほかの端末のコードを入れるのと、同期をやめる・再開するのを受け付ける。
// 📝 設定画面は app.ts が innerHTML で描くので、<tsume-sync> という要素にして、状態の描き直しと操作を自分で受け持つ
import { normalizeCode } from '../history/protocol';
import type { HistoryStore, SyncSnapshot } from '../history/store';
import { icon, lead } from './settingsView';

const OFFLINE_MESSAGE = 'サーバーにつながりませんでした。時間をおいて、もう一度試してください。';
const CODE_WARNING = 'コードを忘れると履歴は戻せません。コードを知っている人は、あなたの履歴を見たり書き加えたりできます。';

interface UiState {
  entering: boolean;
  input: string;
  busy: boolean;
  error: string;
  confirmingLeave: boolean;
  copied: '' | 'ok' | 'failed';
}

const freshUi = (): UiState => ({ entering: false, input: '', busy: false, error: '', confirmingLeave: false, copied: '' });

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const time = (at: number) => new Date(at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** 保存の状態の行。未送信・オフラインも、この行の言葉で見せる */
export function statusText({ status, code, pending, lastSyncedAt }: SyncSnapshot): { title: string; hint: string; warn?: boolean } {
  const waiting = pending ? `未送信 ${pending}件` : '';
  const last = lastSyncedAt ? `最後の同期 ${time(lastSyncedAt)}` : '';
  if (status === 'syncing') return { title: '同期中…', hint: waiting || last };
  if (status === 'full') return { title: 'コードを作れません', hint: 'コードの数が上限です。ほかの端末のコードがあれば入れられます', warn: true };
  if (status === 'offline') return { title: 'サーバーにつながりません', hint: `解答は端末に残し、後で送ります${waiting && ` · ${waiting}`}`, warn: true };
  if (pending) return { title: waiting, hint: '10問ごとと、アプリを開閉したときに送ります' };
  if (!code) return { title: 'コードはまだありません', hint: '最初の1問を解くと作ります' };
  return { title: 'サーバーに保存済み', hint: last };
}

const actionRow = (action: string, name: Parameters<typeof lead>[0], title: string, hint: string, extra = '') =>
  `<button type="button" class="set-row set-row--button" data-sync="${action}"${extra}>${lead(name, title, hint)}</button>`;

function html(snapshot: SyncSnapshot, ui: UiState): string {
  const { code, stopped } = snapshot;
  let status: string;
  if (stopped) {
    status = `<div class="set-row">${lead('cloudOff', '同期をやめています', 'これからの解答はサーバーに送りません')}
      <button type="button" class="set-action" data-sync="resume"${ui.busy ? ' disabled' : ''}>再開</button></div>`;
  } else {
    const { title, hint, warn } = statusText(snapshot);
    status = `<div class="set-row${warn ? ' set-row--warn' : ''}" role="status">${lead('cloud', title, hint)}
      <button type="button" class="set-action set-action--icon" data-sync="now" aria-label="今すぐ同期"${snapshot.status === 'syncing' ? ' disabled' : ''}>${icon('sync')}</button></div>`;
  }
  const copyHint = ui.copied === 'ok' ? 'コピーしました' : ui.copied === 'failed' ? 'コピーできませんでした' : '控えておくと履歴を戻せます';
  const codeRow = code
    ? `<div class="set-row">${lead('key', 'この端末のコード', copyHint)}
        <code class="set-code">${code}</code>
        <button type="button" class="set-action set-action--icon" data-sync="copy" aria-label="コードをコピー">${icon('copy')}</button></div>`
    : '';
  const join = actionRow('toggle', 'devices', 'ほかの端末のコードを入れる', '履歴を1つにまとめます', ` aria-expanded="${ui.entering}"`);
  const panel = ui.entering
    ? `<div class="set-panel">
        <p>ほかの端末に表示される4文字のコードを入れると、両方の履歴が1つにまとまります。まとめた後は元に戻せません。大文字と小文字は区別します。</p>
        <div class="set-form">
          <input class="set-input" data-sync="input" aria-label="ほかの端末のコード" placeholder="4文字のコード" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
          <button type="button" class="set-action" data-sync="join"${ui.busy ? ' disabled' : ''}>${ui.busy ? '確認中…' : 'このコードを使う'}</button>
        </div>
        ${ui.error ? `<p class="notice" role="alert">${escapeHtml(ui.error)}</p>` : ''}
      </div>`
    : '';
  const leave = stopped
    ? ''
    : actionRow('leave', 'cloudOff', ui.confirmingLeave ? '本当にやめる' : '同期をやめる', ui.confirmingLeave ? 'もう一度押すと、やめます' : '解答は端末に残ります');
  return `<section class="set-group"><h3>同期</h3><div class="set-card">${status}${codeRow}${join}${panel}${leave}</div>
    ${code ? `<p class="set-note">${CODE_WARNING}</p>` : ''}</section>`;
}

export function defineSyncSection(store: HistoryStore): void {
  /** 設定画面が描き直されても、入力中の内容が消えないように要素の外に持つ */
  let ui = freshUi();

  class SyncSection extends HTMLElement {
    private rendered = '';
    private unsubscribe: (() => void) | null = null;

    connectedCallback(): void {
      this.unsubscribe = store.subscribe(() => this.draw());
      this.addEventListener('click', this.onClick);
      this.addEventListener('input', this.onInput);
      this.addEventListener('keydown', this.onKeydown);
      this.draw();
    }

    disconnectedCallback(): void {
      this.unsubscribe?.();
      // 描き直しではすぐ次の要素ができる。できなければ設定画面を閉じたので、次に開くときは初めから
      queueMicrotask(() => {
        if (!document.querySelector('tsume-sync')) ui = freshUi();
      });
    }

    private draw(): void {
      const next = html(store.snapshot, ui);
      if (next === this.rendered) return;
      const focused = this.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.sync : undefined;
      this.innerHTML = this.rendered = next;
      const input = this.querySelector('input');
      if (input) input.value = ui.input;
      if (!focused) return;
      // 押したボタンが無くなったときは、ダイアログにフォーカスを戻す（Escape で閉じられるように）
      const target = this.querySelector<HTMLElement>(`[data-sync="${focused}"]:enabled`) ?? this.closest<HTMLElement>('[role="dialog"]');
      target?.focus({ preventScroll: true });
    }

    private readonly onInput = (e: Event) => {
      ui.input = (e.target as HTMLInputElement).value;
    };

    private readonly onKeydown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || (e.target as HTMLElement).dataset.sync !== 'input') return;
      e.preventDefault();
      void this.join();
    };

    private readonly onClick = (e: Event) => {
      const action = (e.target as HTMLElement).closest<HTMLElement>('[data-sync]')?.dataset.sync;
      if (!action || action === 'input') return;
      const leaving = ui.confirmingLeave;
      ui.confirmingLeave = false;
      if (action === 'now') void store.sync();
      else if (action === 'copy') void this.copy();
      else if (action === 'toggle') ui.entering = !ui.entering;
      else if (action === 'join') void this.join();
      else if (action === 'resume') void store.resume();
      else if (action === 'leave') {
        if (leaving) store.leave();
        else ui.confirmingLeave = true;
      }
      this.draw();
    };

    private async copy(): Promise<void> {
      try {
        await navigator.clipboard.writeText(store.snapshot.code ?? '');
        ui.copied = 'ok';
      } catch {
        ui.copied = 'failed';
      }
      this.redraw();
      setTimeout(() => {
        ui.copied = '';
        this.redraw();
      }, 2000);
    }

    private async join(): Promise<void> {
      if (ui.busy || !ui.input.trim()) return;
      const code = normalizeCode(ui.input);
      if (!code) ui.error = 'コードは、英数字4文字です。';
      else if (code === store.snapshot.code) ui.error = 'この端末のコードです。ほかの端末に表示されるコードを入れてください。';
      else ui.error = '';
      if (!code || ui.error) return this.redraw();
      ui.busy = true;
      this.redraw();
      const result = await store.join(code);
      ui.busy = false;
      if (result === 'invalidCode') ui.error = 'このコードは使えません。';
      else if (result === 'offline') ui.error = OFFLINE_MESSAGE;
      else Object.assign(ui, { entering: false, input: '' });
      this.redraw();
    }

    /** 待っている間に要素が作り直されることがあるので、今ある要素を描き直す */
    private redraw(): void {
      document.querySelector<SyncSection>('tsume-sync')?.draw();
    }
  }

  customElements.define('tsume-sync', SyncSection);
}
