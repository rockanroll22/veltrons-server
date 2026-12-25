import crypto from 'node:crypto';
import { env } from '../config/env';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import {
  answerCallbackQuery,
  callTelegramApi,
  copyTelegramMessage,
  escapeHtml,
  isTelegramConfigured,
  sendTelegramDirectMessage,
  type TelegramInlineButton,
} from './telegramService';

type TicketCategory =
  | 'deposit'
  | 'withdrawal'
  | 'registration'
  | 'income'
  | 'support'
  | 'status';

interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string; title?: string };
  text?: string;
  caption?: string;
  photo?: unknown[];
  document?: unknown;
  reply_to_message?: TelegramMessage;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  data?: string;
  message?: TelegramMessage;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_TICKET_MAP_SIZE = 2000;

const userCategoryState = new Map<number, { category: TicketCategory; updatedAt: number }>();
const supportMsgToUser = new Map<number, { userChatId: number; ticketId: string; category: string }>();

let botStarted = false;
let botStopped = false;
let updateOffset = 0;

function getSupportChatId(): string {
  return (env.TELEGRAM_SUPPORT_CHAT_ID || env.TELEGRAM_ADMIN_CHAT_ID || '').trim();
}

function formatUserLabel(user?: TelegramUser): string {
  if (!user) return 'Unknown User';
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || 'Member';
  return user.username ? `${escapeHtml(name)} (@${escapeHtml(user.username)})` : escapeHtml(name);
}

function setUserState(userId: number, category: TicketCategory): void {
  userCategoryState.set(userId, { category, updatedAt: Date.now() });
}

function getUserState(userId: number): TicketCategory | null {
  const entry = userCategoryState.get(userId);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > SESSION_TTL_MS) {
    userCategoryState.delete(userId);
    return null;
  }
  return entry.category;
}

function rememberSupportMessage(
  supportMessageId: number,
  userChatId: number,
  ticketId: string,
  category: string
): void {
  if (supportMsgToUser.size >= MAX_TICKET_MAP_SIZE) {
    const oldestKey = supportMsgToUser.keys().next().value;
    if (oldestKey !== undefined) supportMsgToUser.delete(oldestKey);
  }
  supportMsgToUser.set(supportMessageId, { userChatId, ticketId, category });
}

function getMainMenuKeyboard(): TelegramInlineButton[][] {
  return [
    [
      { text: 'Deposit / Top-Up', callback_data: 'cat:deposit' },
      { text: 'Withdrawal Issue', callback_data: 'cat:withdrawal' },
    ],
    [
      { text: 'Registration / Login', callback_data: 'cat:registration' },
      { text: 'Income & Rewards', callback_data: 'cat:income' },
    ],
    [
      { text: 'Check ID Status', callback_data: 'cat:status' },
      { text: 'Business Plan', callback_data: 'cat:plan' },
    ],
    [{ text: 'Talk to Live Support', callback_data: 'cat:support' }],
    [{ text: 'Open Veltrons App', url: 'https://veltrons.io/app' }],
  ];
}

function getBackMenuKeyboard(): TelegramInlineButton[][] {
  return [[{ text: 'Back to Main Menu', callback_data: 'menu:main' }]];
}

function getWelcomeMessage(firstName?: string): string {
  const name = escapeHtml(firstName || 'there');
  return [
    `<b>Welcome to Veltrons Official Support, ${name}!</b>`,
    '',
    'Choose your query type below or use a command:',
    '• /deposit — Deposit / Top-Up / Payment not showing',
    '• /withdrawal — Withdrawal / Payout / UNDER_REVIEW',
    '• /registration — Wallet connect / Referral link / Login',
    '• /income — Growth Reward, Global, Matching & VIP',
    '• /status — Check account status by <code>VELT-XXXXXX</code>',
    '• /plan — Instant Veltrons Business Plan summary',
    '• /support — Send message or screenshot to our team',
  ].join('\n');
}

function getCategoryPrompt(category: Exclude<TicketCategory, 'status'>): {
  title: string;
  text: string;
} {
  switch (category) {
    case 'deposit':
      return {
        title: 'DEPOSIT / TOP-UP',
        text: [
          '<b>Deposit / Top-Up Support</b>',
          '',
          '<b>Quick Checklist:</b>',
          '• Network must be <b>BNB Smart Chain (BEP-20 USDT)</b>',
          '• Minimum activation: <b>$10 USDT</b> (plus small BNB for gas)',
          '• Wait 10–30 seconds for on-chain confirmation',
          '',
          '<b>Still facing an issue?</b> Reply right here with:',
          '1. Your <b>VELT ID</b> (or wallet address)',
          '2. <b>Amount</b> deposited',
          '3. <b>TxHash</b> or payment screenshot',
          '',
          'Our support team will review and reply directly in this chat.',
        ].join('\n'),
      };
    case 'withdrawal':
      return {
        title: 'WITHDRAWAL / PAYOUT',
        text: [
          '<b>Withdrawal / Payout Support</b>',
          '',
          '<b>Quick Info:</b>',
          '• Minimum withdrawal: <b>$10 USDT</b>',
          '• Split: <b>50% instant payout</b> to your wallet & <b>50% auto-reinvest</b>',
          '• Status <code>UNDER_REVIEW</code> means manual safety check is active',
          '',
          '<b>Need help with a payout?</b> Reply right here with:',
          '1. Your <b>VELT ID</b>',
          '2. <b>Withdrawal amount</b> & date',
          '3. Screenshot (if available)',
          '',
          'Our support team will verify and reply directly in this chat.',
        ].join('\n'),
      };
    case 'registration':
      return {
        title: 'REGISTRATION / WALLET',
        text: [
          '<b>Registration / Wallet Connect Support</b>',
          '',
          '<b>Quick Tips:</b>',
          '• Open <b>veltrons.io/app</b> inside TokenPocket / MetaMask DApp browser',
          '• Switch network to <b>BNB Smart Chain (BEP-20)</b>',
          '• A sponsor must have an <b>active ID ($10+ package)</b> before their referral link works',
          '• If session expires, reopen and tap <b>Connect Wallet</b> to auto-reconnect',
          '',
          '<b>Still stuck?</b> Reply here with your issue & screenshot.',
        ].join('\n'),
      };
    case 'income':
      return {
        title: 'INCOME & REWARDS',
        text: [
          '<b>Income & Rewards Support</b>',
          '',
          '<b>Key Rules:</b>',
          '• <b>Growth Reward</b>: 40% Qualification Wallet (180 days $10–$500 / 360 days $1,000+)',
          '• <b>Global Team</b>: 15 Upline + 15 Downline instant payouts',
          '• <b>Level Income</b>: L1–L9 instant commissions',
          '• <b>Matching Income</b>: Daily 12:00 AM IST, up to <b>20 tree levels</b>, max <b>$0.50 / pt</b>',
          '• <b>VIP / Diamond</b>: VIP-1 ($500) to VIP-5 ($2,000/day), Diamond ($3k), Double Diamond ($4k), Veltron King ($5k/day)',
          '',
          '<b>Have a question about your earnings?</b> Reply here with your <b>VELT ID</b> & details.',
        ].join('\n'),
      };
    case 'support':
    default:
      return {
        title: 'GENERAL SUPPORT',
        text: [
          '<b>Live Human Support</b>',
          '',
          'Write your question below (or send a screenshot).',
          'Include your <b>VELT ID</b> if your query is about an account.',
          '',
          'Our support team will respond directly in this chat.',
        ].join('\n'),
      };
  }
}

function getBusinessPlanSummary(): string {
  return [
    '<b>Veltrons Business Plan — Quick Summary</b>',
    '',
    '• <b>Minimum Activation</b>: $10 USDT (BEP-20)',
    '• <b>Top-Up Split</b>: 40% Growth Qualification / 60% System & Pools',
    '• <b>Level Income</b>: Instant L1–L9 commissions',
    '• <b>Global Team</b>: 15 Upline + 15 Downline seats',
    '• <b>Matching Income</b>: 20 tree levels depth, max <b>$0.50 / point</b> (12:00 AM IST)',
    '• <b>VIP Caps</b>: VIP-1 ($500) · VIP-5 ($2,000/day)',
    '• <b>Diamond &amp; King Caps</b>:',
    '  – Diamond (3 legs): <b>$3,000/day</b>',
    '  – Double Diamond (4 legs): <b>$4,000/day</b>',
    '  – Veltron King (5 legs): <b>$5,000/day</b>',
    '• <b>Withdrawals</b>: 50% payout / 50% auto-reinvest',
    '',
    'Visit: https://veltrons.io/app',
  ].join('\n');
}

function formatDiamondLabel(tier?: string | null): string {
  if (!tier) return 'None';
  if (tier === 'TRIPLE_DIAMOND') return 'Veltron King';
  if (tier === 'DOUBLE_DIAMOND') return 'Double Diamond';
  if (tier === 'DIAMOND') return 'Diamond';
  return tier;
}

async function handleStatusLookup(chatId: number, rawCode?: string): Promise<void> {
  const memberCode = (rawCode ?? '').trim().toUpperCase();
  if (!/^VELT-[A-Z0-9]{4,16}$/.test(memberCode)) {
    setUserState(chatId, 'status');
    await sendTelegramDirectMessage(
      chatId,
      [
        '<b>Check Account Status</b>',
        '',
        'Send your Member Code in the format: <code>VELT-XXXXXX</code>',
        '<i>Example: /status VELT-ROOT01</i>',
      ].join('\n'),
      { inlineKeyboard: getBackMenuKeyboard() }
    );
    return;
  }

  userCategoryState.delete(chatId);
  if (!isDatabaseConfigured()) {
    await sendTelegramDirectMessage(chatId, 'Status service is temporarily unavailable.');
    return;
  }

  const user = await prisma.user.findUnique({
    where: { memberCode },
    select: {
      id: true,
      memberCode: true,
      status: true,
      vipMemberships: {
        where: { status: 'QUALIFIED' },
        orderBy: { vipLevel: 'desc' },
        take: 1,
        select: { vipLevel: true },
      },
      diamondMemberships: {
        where: { status: 'QUALIFIED' },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { diamondTier: true },
      },
    },
  });

  if (!user) {
    await sendTelegramDirectMessage(
      chatId,
      `No account found for <code>${escapeHtml(memberCode)}</code>. Please check the Member ID and try again.`,
      { inlineKeyboard: getBackMenuKeyboard() }
    );
    return;
  }

  const [confirmedOrdersCount, directReferralsCount] = await Promise.all([
    prisma.packageOrder.count({ where: { userId: user.id, status: 'CONFIRMED' } }),
    prisma.referral.count({ where: { sponsorId: user.id } }),
  ]);
  const isActivated = confirmedOrdersCount > 0;
  const vipLabel = user.vipMemberships[0]?.vipLevel ? `VIP-${user.vipMemberships[0].vipLevel}` : 'None';
  const diamondLabel = formatDiamondLabel(user.diamondMemberships[0]?.diamondTier);

  await sendTelegramDirectMessage(
    chatId,
    [
      `<b>Account Status: <code>${escapeHtml(user.memberCode)}</code></b>`,
      '',
      `• Package Status: <b>${isActivated ? 'ACTIVE' : 'NOT ACTIVATED'}</b>`,
      `• Account: <b>${escapeHtml(user.status)}</b>`,
      `• Direct Referrals: <b>${directReferralsCount}</b>`,
      `• VIP Rank: <b>${escapeHtml(vipLabel)}</b>`,
      `• Diamond / King Rank: <b>${escapeHtml(diamondLabel)}</b>`,
      '',
      '<i>For privacy, wallet addresses &amp; balances are never shown in Telegram.</i>',
    ].join('\n'),
    { inlineKeyboard: getBackMenuKeyboard() }
  );
}

async function forwardTicketToSupport(
  msg: TelegramMessage,
  category: Exclude<TicketCategory, 'status'>
): Promise<void> {
  const supportChatId = getSupportChatId();
  if (!supportChatId) {
    await sendTelegramDirectMessage(
      msg.chat.id,
      'Support team channel is not connected yet. Please try again shortly.'
    );
    return;
  }

  const ticketId = `VLT-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const catLabel = category.toUpperCase();
  const userLabel = formatUserLabel(msg.from);
  const bodyText = msg.text || msg.caption || '';

  const headerLines = [
    `<b>#${ticketId} | ${catLabel}</b>`,
    `From: ${userLabel} (<code>TG:${msg.chat.id}</code>)`,
  ];

  let routedMessageId: number | undefined;

  if (msg.photo || msg.document) {
    const copied = await copyTelegramMessage({
      toChatId: supportChatId,
      fromChatId: msg.chat.id,
      messageId: msg.message_id,
      caption: [...headerLines, bodyText ? `\n${escapeHtml(bodyText)}` : ''].join('\n'),
    });
    routedMessageId = copied.messageId;
  } else {
    const sent = await sendTelegramDirectMessage(
      supportChatId,
      [...headerLines, '', escapeHtml(bodyText || '(empty message)')].join('\n')
    );
    routedMessageId = sent.messageId;
  }

  if (routedMessageId) {
    rememberSupportMessage(routedMessageId, msg.chat.id, ticketId, catLabel);
  }

  await sendTelegramDirectMessage(
    msg.chat.id,
    [
      `<b>Ticket Received: <code>#${ticketId}</code></b>`,
      `Category: <b>${catLabel}</b>`,
      '',
      'Our support team has received your message and will reply directly in this chat.',
    ].join('\n'),
    { inlineKeyboard: getBackMenuKeyboard() }
  );
}

async function handleAdminGroupReply(msg: TelegramMessage): Promise<void> {
  const repliedTo = msg.reply_to_message;
  if (!repliedTo) return;

  let target = supportMsgToUser.get(repliedTo.message_id);

  // Fallback after restart: parse TG:<chatId> from the replied message text or caption
  if (!target) {
    const refText = repliedTo.text || repliedTo.caption || '';
    const match = refText.match(/TG:(\d+)/);
    const ticketMatch = refText.match(/#(VLT-[A-Z0-9]+)/);
    if (match) {
      target = {
        userChatId: Number(match[1]),
        ticketId: ticketMatch?.[1] ?? 'SUPPORT',
        category: 'SUPPORT',
      };
    }
  }
  if (!target) return;

  const adminName = msg.from?.first_name ? escapeHtml(msg.from.first_name) : 'Support Team';
  const replyText = msg.text || msg.caption || '';

  if (msg.photo || msg.document) {
    const copied = await copyTelegramMessage({
      toChatId: target.userChatId,
      fromChatId: msg.chat.id,
      messageId: msg.message_id,
      caption: [
        `<b>Reply from Veltrons Support (#${escapeHtml(target.ticketId)})</b>`,
        replyText ? escapeHtml(replyText) : '',
      ]
        .filter(Boolean)
        .join('\n'),
    });
    if (copied.ok) {
      await sendTelegramDirectMessage(
        msg.chat.id,
        `Delivered to user for <code>#${escapeHtml(target.ticketId)}</code>.`,
        { replyToMessageId: msg.message_id }
      );
    }
    return;
  }

  if (!replyText.trim()) return;
  const delivered = await sendTelegramDirectMessage(
    target.userChatId,
    [
      `<b>Reply from Veltrons Support (#${escapeHtml(target.ticketId)})</b>`,
      '',
      escapeHtml(replyText),
      '',
      `<i>— ${adminName}</i>`,
    ].join('\n')
  );

  if (delivered.ok) {
    await sendTelegramDirectMessage(
      msg.chat.id,
      `Reply sent to user for <code>#${escapeHtml(target.ticketId)}</code>.`,
      { replyToMessageId: msg.message_id }
    );
  }
}

async function handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
  const data = query.data ?? '';
  const chatId = query.message?.chat.id ?? query.from.id;

  await answerCallbackQuery(query.id);

  if (data === 'menu:main') {
    userCategoryState.delete(chatId);
    await sendTelegramDirectMessage(chatId, getWelcomeMessage(query.from.first_name), {
      inlineKeyboard: getMainMenuKeyboard(),
    });
    return;
  }

  if (data === 'cat:plan') {
    userCategoryState.delete(chatId);
    await sendTelegramDirectMessage(chatId, getBusinessPlanSummary(), {
      inlineKeyboard: getBackMenuKeyboard(),
    });
    return;
  }

  if (data === 'cat:status') {
    await handleStatusLookup(chatId);
    return;
  }

  if (data.startsWith('cat:')) {
    const rawCat = data.slice(4) as Exclude<TicketCategory, 'status'>;
    if (['deposit', 'withdrawal', 'registration', 'income', 'support'].includes(rawCat)) {
      setUserState(chatId, rawCat);
      const prompt = getCategoryPrompt(rawCat);
      await sendTelegramDirectMessage(chatId, prompt.text, {
        inlineKeyboard: getBackMenuKeyboard(),
      });
    }
  }
}

async function handleIncomingMessage(msg: TelegramMessage): Promise<void> {
  if (!msg.from || msg.from.is_bot) return;

  const supportChatId = getSupportChatId();
  const chatIdStr = String(msg.chat.id);
  const rawText = (msg.text ?? '').trim();
  const [rawCommand, ...args] = rawText.split(/\s+/);
  const command = rawCommand.startsWith('/')
    ? rawCommand.split('@')[0].toLowerCase()
    : '';

  // Inside Support/Admin Group: route replies to tickets, and allow quick /status or /plan checks
  if (supportChatId && chatIdStr === supportChatId) {
    if (command === '/status') {
      await handleStatusLookup(msg.chat.id, args[0]);
      return;
    }
    if (command === '/plan') {
      await sendTelegramDirectMessage(msg.chat.id, getBusinessPlanSummary());
      return;
    }
    await handleAdminGroupReply(msg);
    return;
  }

  // Only respond to commands/tickets in private DMs
  if (msg.chat.type !== 'private') return;

  if (command === '/start' || command === '/menu' || command === '/help') {
    userCategoryState.delete(msg.chat.id);
    await sendTelegramDirectMessage(msg.chat.id, getWelcomeMessage(msg.from.first_name), {
      inlineKeyboard: getMainMenuKeyboard(),
    });
    return;
  }

  if (command === '/plan') {
    userCategoryState.delete(msg.chat.id);
    await sendTelegramDirectMessage(msg.chat.id, getBusinessPlanSummary(), {
      inlineKeyboard: getBackMenuKeyboard(),
    });
    return;
  }

  if (command === '/status') {
    await handleStatusLookup(msg.chat.id, args[0]);
    return;
  }

  const commandCategoryMap: Record<string, Exclude<TicketCategory, 'status'>> = {
    '/deposit': 'deposit',
    '/topup': 'deposit',
    '/withdrawal': 'withdrawal',
    '/withdraw': 'withdrawal',
    '/registration': 'registration',
    '/register': 'registration',
    '/login': 'registration',
    '/income': 'income',
    '/rewards': 'income',
    '/support': 'support',
  };

  const matchedCategory = commandCategoryMap[command];
  if (matchedCategory) {
    setUserState(msg.chat.id, matchedCategory);
    const prompt = getCategoryPrompt(matchedCategory);
    await sendTelegramDirectMessage(msg.chat.id, prompt.text, {
      inlineKeyboard: getBackMenuKeyboard(),
    });
    return;
  }

  // Non-command message in DM: handle status lookup or forward to Support Group
  const activeState = getUserState(msg.chat.id);
  if (activeState === 'status') {
    await handleStatusLookup(msg.chat.id, rawText);
    return;
  }

  const targetCategory: Exclude<TicketCategory, 'status'> = activeState ?? 'support';

  await forwardTicketToSupport(msg, targetCategory);
}

async function registerBotCommands(): Promise<void> {
  const res = await callTelegramApi('setMyCommands', {
    commands: [
      { command: 'start', description: 'Main menu & problem categories' },
      { command: 'deposit', description: 'Deposit / Top-Up / Payment help' },
      { command: 'withdrawal', description: 'Withdrawal / Payout / Review help' },
      { command: 'registration', description: 'Registration / Wallet / Referral help' },
      { command: 'income', description: 'Growth, Global, Matching & VIP info' },
      { command: 'status', description: 'Check public status by VELT-ID' },
      { command: 'plan', description: 'Veltrons Business Plan summary' },
      { command: 'support', description: 'Live human support chat' },
    ],
  });
  if (res.ok) {
    console.log('[TelegramBot] Commands menu registered');
  } else {
    console.warn(`[TelegramBot] setMyCommands failed: ${res.description ?? res.errorCode}`);
  }
}

async function pollLoop(): Promise<void> {
  while (!botStopped) {
    const res = await callTelegramApi<TelegramUpdate[]>(
      'getUpdates',
      {
        offset: updateOffset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      },
      35000
    );

    if (!res.ok) {
      if (res.errorCode === 409) {
        console.warn('[TelegramBot] Polling conflict (409) — retrying in 5s');
        await new Promise((r) => setTimeout(r, 5000));
      } else {
        await new Promise((r) => setTimeout(r, 3000));
      }
      continue;
    }

    const updates = res.result ?? [];
    for (const update of updates) {
      updateOffset = Math.max(updateOffset, update.update_id + 1);
      try {
        if (update.callback_query) {
          await handleCallbackQuery(update.callback_query);
        } else if (update.message) {
          await handleIncomingMessage(update.message);
        }
      } catch (err) {
        console.error(
          '[TelegramBot] Update handler error:',
          err instanceof Error ? err.message : err
        );
      }
    }
  }
}

export function startTelegramBot(): void {
  if (botStarted) return;
  if (!isTelegramConfigured()) {
    console.log('[TelegramBot] Disabled (TELEGRAM_BOT_TOKEN not set)');
    return;
  }

  botStarted = true;
  botStopped = false;
  console.log('[TelegramBot] Polling started');
  void registerBotCommands();
  void pollLoop();
}

export function stopTelegramBot(): void {
  botStopped = true;
}
