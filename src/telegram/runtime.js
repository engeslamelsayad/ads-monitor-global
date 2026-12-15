const TelegramBot = require('node-telegram-bot-api');
const registry = require('../core/registry');
const logger = require('../utils/logger');

// تشغيل بوت Telegram لكل عميل في نفس السيرفر (polling مستقل لكل بوت)

const pollingErrors = new Map(); // tenantId → آخر وقت تسجيل خطأ (منع إغراق الـ logs)

async function startTenantBot(tenant) {
  if (tenant.bot) return tenant.bot;
  const bot = new TelegramBot(tenant.botToken, { polling: { interval: 1000, autoStart: false, params: { timeout: 10 } } });
  const me = await bot.getMe(); // يتأكد إن التوكن صالح قبل ما نبدأ
  tenant.bot = bot;
  tenant.botUsername = me.username;

  bot.on('polling_error', (err) => {
    const last = pollingErrors.get(tenant.id) || 0;
    if (Date.now() - last > 5 * 60 * 1000) {
      pollingErrors.set(tenant.id, Date.now());
      tenant.log.error('Telegram polling error', err);
    }
    // 401 = التوكن اتلغى من BotFather → نوقف البوت ده بس
    if (err.response?.statusCode === 401 || /401|Unauthorized/.test(err.message)) {
      tenant.log.error('Bot token revoked — stopping this tenant bot');
      stopTenantBot(tenant);
      registry.update(tenant.id, { active: false, disabledReason: 'bot_token_revoked' });
    }
  });

  require('./commands').register(tenant);
  await bot.startPolling();
  tenant.log.success(`Bot @${me.username} online`);
  return bot;
}

async function stopTenantBot(tenant) {
  if (!tenant.bot) return;
  try { await tenant.bot.stopPolling({ cancel: true }); } catch {}
  tenant.bot.removeAllListeners();
  tenant.bot = null;
  tenant.log.info('Bot stopped');
}

// لو البوت ما اشتغلش بسبب مشكلة شبكة مؤقتة وقت التشغيل، نعيد المحاولة لوحدنا (15ث، 30ث، ... لحد 5 دقايق)
const retries = new Map();
function scheduleRetry(tenant, err, attempt = 1) {
  if (err?.response?.statusCode === 401 || /401|Unauthorized/.test(err?.message || '')) return; // التوكن نفسه بايظ
  clearTimeout(retries.get(tenant.id));
  const delay = Math.min(15000 * 2 ** (attempt - 1), 5 * 60000);
  tenant.log.info(`Retrying bot start in ${Math.round(delay / 1000)}s (attempt ${attempt})`);
  retries.set(tenant.id, setTimeout(async () => {
    retries.delete(tenant.id);
    const t = registry.get(tenant.id);
    if (!t || !t.active || t.bot) return;
    try { await startTenantBot(t); } catch (e) { t.log.error('Retry failed', e); scheduleRetry(t, e, attempt + 1); }
  }, delay));
}

async function startAll() {
  const tenants = registry.loadAll();
  let ok = 0;
  for (const t of tenants) {
    if (!t.active) continue;
    try { await startTenantBot(t); ok++; } catch (err) { t.log.error('Failed to start bot', err); scheduleRetry(t, err); }
    await new Promise(r => setTimeout(r, 300));
  }
  logger.success(`Tenant bots online: ${ok}/${tenants.filter(t => t.active).length}`);
}

module.exports = { startTenantBot, stopTenantBot, startAll };
