import { env } from '../config/env';

export interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramSendResult {
  ok: boolean;
  messageId?: number;
}

export function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function maskWallet(address?: string | null): string {
  const value = (address ?? '').trim();
  if (value.length < 10) return value || 'N/A';
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

export function isTelegramConfigured(): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN?.trim());
}

export async function callTelegramApi<T = unknown>(
  method: string,
  payload: Record<string, unknown>,
  timeoutMs = 15000
): Promise<{ ok: boolean; result?: T; errorCode?: number; description?: string }> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    return { ok: false, description: 'TELEGRAM_BOT_TOKEN_NOT_SET' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = (await res.json()) as {
      ok: boolean;
      result?: T;
      error_code?: number;
      description?: string;
    };
    return {
      ok: Boolean(data.ok),
      result: data.result,
      errorCode: data.error_code,
      description: data.description,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'NETWORK_ERROR';
    return { ok: false, description: message };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendTelegramDirectMessage(
  chatId: string | number,
  htmlText: string,
  options?: {
    inlineKeyboard?: TelegramInlineButton[][];
    replyToMessageId?: number;
    disableWebPagePreview?: boolean;
  }
): Promise<TelegramSendResult> {
  if (!chatId || !isTelegramConfigured()) return { ok: false };

  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text: htmlText,
    parse_mode: 'HTML',
    disable_web_page_preview: options?.disableWebPagePreview ?? true,
  };
  if (options?.inlineKeyboard?.length) {
    payload.reply_markup = { inline_keyboard: options.inlineKeyboard };
  }
  if (options?.replyToMessageId) {
    payload.reply_to_message_id = options.replyToMessageId;
  }

  const res = await callTelegramApi<{ message_id: number }>('sendMessage', payload);
  if (!res.ok) {
    console.warn(`[Telegram] sendMessage failed: ${res.description ?? res.errorCode}`);
    return { ok: false };
  }
  return { ok: true, messageId: res.result?.message_id };
}

export async function copyTelegramMessage(params: {
  toChatId: string | number;
  fromChatId: string | number;
  messageId: number;
  caption?: string;
  replyToMessageId?: number;
}): Promise<TelegramSendResult> {
  if (!params.toChatId || !isTelegramConfigured()) return { ok: false };

  const payload: Record<string, unknown> = {
    chat_id: params.toChatId,
    from_chat_id: params.fromChatId,
    message_id: params.messageId,
  };
  if (params.caption) {
    payload.caption = params.caption;
    payload.parse_mode = 'HTML';
  }
  if (params.replyToMessageId) {
    payload.reply_to_message_id = params.replyToMessageId;
  }

  const res = await callTelegramApi<{ message_id: number }>('copyMessage', payload);
  if (!res.ok) {
    console.warn(`[Telegram] copyMessage failed: ${res.description ?? res.errorCode}`);
    return { ok: false };
  }
  return { ok: true, messageId: res.result?.message_id };
}

export async function answerCallbackQuery(
  callbackQueryId: string,
  text?: string
): Promise<void> {
  if (!isTelegramConfigured()) return;
  await callTelegramApi('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
  });
}

/** Fire-and-forget alert to Admin Alerts Group (`TELEGRAM_ADMIN_CHAT_ID`). */
export function sendAdminAlert(htmlText: string): void {
  const chatId = env.TELEGRAM_ADMIN_CHAT_ID?.trim();
  if (!chatId || !isTelegramConfigured()) return;
  void sendTelegramDirectMessage(chatId, htmlText).catch((err) => {
    console.warn('[Telegram] Admin alert error:', err instanceof Error ? err.message : err);
  });
}

/** Fire-and-forget post to Public Channel (`TELEGRAM_CHANNEL_ID`). Never include secrets or full wallets. */
export function sendChannelPost(htmlText: string): void {
  const chatId = env.TELEGRAM_CHANNEL_ID?.trim();
  if (!chatId || !isTelegramConfigured()) return;
  void sendTelegramDirectMessage(chatId, htmlText).catch((err) => {
    console.warn('[Telegram] Channel post error:', err instanceof Error ? err.message : err);
  });
}

/** Sends a message to the Support Group (`TELEGRAM_SUPPORT_CHAT_ID`). Falls back to Admin Group if empty. */
export async function sendSupportMessage(htmlText: string): Promise<TelegramSendResult> {
  const chatId = (env.TELEGRAM_SUPPORT_CHAT_ID || env.TELEGRAM_ADMIN_CHAT_ID)?.trim();
  if (!chatId || !isTelegramConfigured()) return { ok: false };
  return sendTelegramDirectMessage(chatId, htmlText);
}
