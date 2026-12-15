const crypto = require('crypto');
const actions = require('./actions');

// القواعد التلقائية — العميل بيكتبها من الداشبورد، وبتتقيّم في كل دورة على كل Ad Set متطابق
// مثال: "لو CPP فوق 130% من Max لمدة يومين → قلل الميزانية 30% وبلغني"

const CONDITIONS = {
  cpp_above: { label: 'CPP فوق', unit: '% من Max CPP', min: 100, max: 500, daysAllowed: true },
  cpp_below: { label: 'CPP تحت', unit: '% من Max CPP', min: 10, max: 100, daysAllowed: true },
  spend_no_sales: { label: 'صرف من غير ولا بيعة', unit: '% من Max CPP', min: 50, max: 1000, daysAllowed: false }
};
const ACTIONS = {
  budget_down: 'قلل الميزانية',
  budget_up: 'ارفع الميزانية',
  pause: 'أوقف الـ Ad Set',
  notify: 'بلغني بس'
};
const MAX_AUTO_UP = 50; // أقصى رفع تلقائي في المرة الواحدة
// برا ساعات التنفيذ التلقائي القاعدة بتعمل إيه
const OUTSIDE = {
  confirm: 'تسألني على Telegram',
  notify: 'تبلغني بس',
  skip: 'تستنى لحد ما الوقت ييجي'
};
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

// هل الوقت ده جوه النافذة؟ بتدعم نافذة بتعدي نص الليل (مثلاً 22:00 لـ 07:00)
function inWindow(nowHHMM, from, to) {
  const n = toMin(nowHHMM), f = toMin(from), e = toMin(to);
  if (f === e) return true;
  return f < e ? n >= f && n < e : n >= f || n < e;
}

// قوالب جاهزة — مجموعات: حماية / تقليل / Scale / تنبيه
const NIGHT = { autoFrom: '00:00', autoTo: '07:00', outside: 'confirm' };
const TEMPLATES = [
  { group: 'stop', name: 'صرف من غير مبيعات', desc: 'صرف ضعف الـ Max النهارده ولا بيعة واحدة — يوقفه بعد تأكيدك.',
    condition: 'spend_no_sales', threshold: 200, days: 1, action: 'pause', mode: 'confirm', cooldownHours: 24 },
  { group: 'stop', name: 'نزيف بالليل', desc: 'صرف مرة ونص الـ Max من غير بيع وانت نايم — يوقفه لوحده من 12 لـ 8 الصبح، وبالنهار يسألك.',
    condition: 'spend_no_sales', threshold: 150, days: 1, action: 'pause', mode: 'auto', ...NIGHT, autoTo: '08:00', cooldownHours: 24 },
  { group: 'stop', name: 'CPP ضعف الحد', desc: 'تكلفة البيعة ضعف الـ Max النهارده — بيسألك توقفه.',
    condition: 'cpp_above', threshold: 200, days: 1, action: 'pause', mode: 'confirm', cooldownHours: 24 },
  { group: 'stop', name: 'فاشل 3 أيام', desc: 'CPP فوق 150% تلات أيام ورا بعض — اداله فرصته، بيسألك توقفه.',
    condition: 'cpp_above', threshold: 150, days: 3, action: 'pause', mode: 'confirm', cooldownHours: 48 },
  { group: 'cut', name: 'CPP عالي يومين', desc: 'CPP فوق 130% يومين ورا بعض — قلل 30% بعد تأكيدك.',
    condition: 'cpp_above', threshold: 130, days: 2, action: 'budget_down', pct: 30, mode: 'confirm', cooldownHours: 24 },
  { group: 'cut', name: 'تقليل بالليل', desc: 'نفس الشرط، بس بيقلل 20% لوحده من 12 لـ 7 الصبح، وبالنهار يسألك.',
    condition: 'cpp_above', threshold: 130, days: 2, action: 'budget_down', pct: 20, mode: 'auto', ...NIGHT, cooldownHours: 24 },
  { group: 'cut', name: 'Over Spend بالليل', desc: 'CPP فوق 250% من الحد في أي مراجعة من 12 لـ 7 الصبح — يقلل الميزانية 50% لوحده ويبلغك. بالنهار ما بيعملش حاجة (الميديا باير متابع).',
    condition: 'cpp_above', threshold: 250, days: 1, action: 'budget_down', pct: 50, mode: 'auto', autoFrom: '00:00', autoTo: '07:00', outside: 'skip', cooldownHours: 24 },
  { group: 'cut', name: 'تحسين تدريجي', desc: 'فوق الحد بشوية (110%) تلات أيام — تقليل خفيف 15% من غير ما تخنقه.',
    condition: 'cpp_above', threshold: 110, days: 3, action: 'budget_down', pct: 15, mode: 'confirm', cooldownHours: 48 },
  { group: 'scale', name: 'فرصة Scale 3 أيام', desc: 'CPP تحت 70% من الحد تلات أيام — ارفع 20% بعد تأكيدك.',
    condition: 'cpp_below', threshold: 70, days: 3, action: 'budget_up', pct: 20, mode: 'confirm', cooldownHours: 48 },
  { group: 'scale', name: 'Scale هادي', desc: 'CPP تحت 80% يومين — رفع صغير 15% عشان ما يرجعش للـ Learning.',
    condition: 'cpp_below', threshold: 80, days: 2, action: 'budget_up', pct: 15, mode: 'confirm', cooldownHours: 48 },
  { group: 'scale', name: 'Scale بعد نص الليل', desc: 'CPP تحت 70% يومين — يرفع 20% لوحده بين 12 و 3 الصبح، فالميزانية الجديدة تاخد يوم كامل.',
    condition: 'cpp_below', threshold: 70, days: 2, action: 'budget_up', pct: 20, mode: 'auto', autoFrom: '00:00', autoTo: '03:00', outside: 'skip', cooldownHours: 48 },
  { group: 'notify', name: 'تنبيه مبكر', desc: 'صرف قد الـ Max ولسه مفيش بيعة — تنبيه بس عشان تبص عليه بدري.',
    condition: 'spend_no_sales', threshold: 100, days: 1, action: 'notify', cooldownHours: 12 },
  { group: 'notify', name: 'نجم النهارده', desc: 'CPP تحت نص الحد النهارده — تنبيه بفرصة واضحة.',
    condition: 'cpp_below', threshold: 50, days: 1, action: 'notify', cooldownHours: 24 }
];
const TEMPLATE_GROUPS = { stop: 'إيقاف النزيف', cut: 'تقليل الميزانية', scale: 'Scale', notify: 'تنبيهات بس' };

class RuleError extends Error { constructor(m) { super(m); this.status = 400; this.expose = true; } }

function validateRule(t, input, existing = {}) {
  const r = { ...existing, ...input };
  const out = {
    id: existing.id || `r${crypto.randomBytes(4).toString('hex')}`,
    name: String(r.name || '').trim().slice(0, 60),
    enabled: r.enabled !== false,
    product: r.product ? String(r.product) : null,
    condition: r.condition,
    threshold: parseFloat(r.threshold),
    days: parseInt(r.days) || 1,
    action: r.action,
    pct: r.action === 'budget_down' || r.action === 'budget_up' ? parseInt(r.pct) : null,
    mode: r.mode === 'auto' ? 'auto' : 'confirm',
    cooldownHours: parseInt(r.cooldownHours) || 24,
    // ساعات التنفيذ التلقائي (null = طول اليوم)
    autoFrom: r.autoFrom ? String(r.autoFrom) : null,
    autoTo: r.autoTo ? String(r.autoTo) : null,
    outside: OUTSIDE[r.outside] ? r.outside : 'confirm',
    createdAt: existing.createdAt || Date.now()
  };
  const c = CONDITIONS[out.condition];
  if (!c) throw new RuleError('اختار الشرط');
  if (!ACTIONS[out.action]) throw new RuleError('اختار الإجراء');
  if (isNaN(out.threshold) || out.threshold < c.min || out.threshold > c.max) throw new RuleError(`النسبة لازم تكون بين ${c.min}% و ${c.max}%`);
  if (!c.daysAllowed) out.days = 1;
  if (out.days < 1 || out.days > 7) throw new RuleError('عدد الأيام من 1 لـ 7');
  if (out.product && !t.products.some(p => p.name === out.product)) throw new RuleError('المنتج مش موجود');
  if (out.pct != null) {
    if (isNaN(out.pct) || out.pct < 5 || out.pct > (out.action === 'budget_down' ? 90 : 200)) throw new RuleError('نسبة الميزانية غير صالحة');
    if (out.action === 'budget_up' && out.mode === 'auto' && out.pct > MAX_AUTO_UP) throw new RuleError(`الرفع التلقائي أقصاه ${MAX_AUTO_UP}% — أو خليه بتأكيد`);
  }
  if (out.action === 'notify') out.mode = 'auto';
  if (out.mode !== 'auto' || out.action === 'notify' || !out.autoFrom || !out.autoTo) { out.autoFrom = null; out.autoTo = null; }
  if (out.autoFrom && (!HHMM.test(out.autoFrom) || !HHMM.test(out.autoTo))) throw new RuleError('الوقت لازم يكون بالشكل 00:00');
  if (out.autoFrom && out.autoFrom === out.autoTo) throw new RuleError('وقت البداية والنهاية لازم يختلفوا');
  if (out.cooldownHours < 1 || out.cooldownHours > 168) throw new RuleError('الانتظار بين مرتين من 1 لـ 168 ساعة');
  if (!out.name) out.name = describeCondition(out);
  return out;
}

function describeCondition(r) {
  const c = CONDITIONS[r.condition];
  const daysTxt = c?.daysAllowed && r.days > 1 ? ` لمدة ${r.days} أيام متتالية` : '';
  return `${c?.label || r.condition} ${r.threshold}%${daysTxt}`;
}
function describeAction(r) {
  return r.pct ? `${ACTIONS[r.action]} ${r.pct}%` : ACTIONS[r.action];
}
// طريقة التنفيذ بالكلام
function describeMode(r) {
  if (r.action === 'notify') return 'إشعار بس';
  if (r.mode !== 'auto') return 'بتأكيد منك على Telegram';
  if (!r.autoFrom) return 'تلقائي طول اليوم';
  return `تلقائي من ${r.autoFrom} لـ ${r.autoTo}، وبرا الوقت ده ${OUTSIDE[r.outside || 'confirm']}`;
}

// هل الشرط متحقق؟ history = صفوف الـ Ad Set مرتبة بالتاريخ (آخرها النهارده)
function conditionMet(rule, history, maxCpp, settings) {
  if (!maxCpp) return false;
  const lim = maxCpp * rule.threshold / 100;
  const days = rule.days || 1;
  const recent = history.slice(-days);
  if (recent.length < days) return false;
  // الأيام لازم تكون متتالية
  for (let i = 1; i < recent.length; i++) {
    if ((Date.parse(recent[i].date) - Date.parse(recent[i - 1].date)) !== 86400000) return false;
  }
  return recent.every(r => {
    const sp = r.spend || 0, pu = r.purchases || 0;
    if (rule.condition === 'cpp_above') return pu > 0 ? sp / pu > lim : sp > lim;
    if (rule.condition === 'cpp_below') return pu >= (settings.minPurchases || 1) && sp / pu < lim;
    if (rule.condition === 'spend_no_sales') return pu === 0 && sp >= lim;
    return false;
  });
}

// بيتنادي من الدورة بعد حفظ أرقام النهارده
async function evaluate(t, items, opts = {}) {
  const rules = t.rules.filter(r => r.enabled);
  if (!rules.length) return { fired: 0 };
  const { send } = require('../telegram/messenger');
  const s = t.settings;
  let fired = 0;
  const today = t.today();
  const nowHHMM = require('date-fns-tz').formatInTimeZone(new Date(opts.now || Date.now()), t.tz, 'HH:mm');

  for (const it of items) {
    const hist = t.db.getAdsetHistory(it.adsetKey, t.daysAgo(7)).filter(r => r.date <= today);
    if (!hist.length || hist[hist.length - 1].date !== today) continue;
    for (const rule of rules) {
      if (rule.product && rule.product !== it.product.name) continue;
      if (!conditionMet(rule, hist, it.product.maxCpp, s)) continue;
      const type = `rule:${rule.id}`;
      if (t.db.wasAlertedRecently(it.adsetKey, it.product.name, type, rule.cooldownHours * 3600000)) continue;
      // الطريقة الفعلية دلوقتي: التلقائي برا ساعاته بيتحول لتأكيد أو إشعار أو بيستنى
      let how = rule.action === 'notify' ? 'notify' : rule.mode === 'auto' ? 'auto' : 'confirm';
      let outsideNote = '';
      if (how === 'auto' && rule.autoFrom && !inWindow(nowHHMM, rule.autoFrom, rule.autoTo)) {
        if (rule.outside === 'skip') continue; // من غير cooldown عشان تشتغل أول ما الوقت ييجي
        how = rule.outside === 'notify' ? 'notify' : 'confirm';
        outsideNote = `\n🕐 برا ساعات التنفيذ التلقائي (${rule.autoFrom} لـ ${rule.autoTo})`;
      }
      t.db.logAlert(it.product.name, it.adsetKey, type, rule.name);
      fired++;

      const ctx = {
        platform: it.platform, accountId: it.accountId, adsetId: it.adsetKey, adsetName: it.adset.name,
        campaignId: it.campaign.id, campaignName: it.campaign.name, productName: it.product.name, dailyBudget: it.adset.dailyBudget
      };
      const m = it.metrics;
      const facts = `${it.product.name} | النهارده: صرف ${Math.round(m.spend)} ${t.currency} | مبيعات ${m.purchases} | CPP ${m.purchases ? Math.round(m.spend / m.purchases) : '—'} (Max ${it.product.maxCpp})`;
      const head = `📐 قاعدة: ${rule.name}\nالشرط: ${describeCondition(rule)}\nالإجراء: ${describeAction(rule)}${how === 'auto' ? ' (تلقائي)' : ''}${outsideNote}\n\n📑 ${ctx.adsetName}\n📦 ${facts}`;

      try {
        if (how === 'notify') {
          for (const cid of t.users) await send(t, cid, head, { plain: true }).catch(() => {});
        } else if (how === 'auto') {
          const actor = { via: 'rule', chatId: rule.name, note: describeCondition(rule) };
          if (rule.action === 'pause') await actions.pause(t, ctx, actor, { log: { rule: rule.id } });
          else {
            const r = await actions.changeBudget(t, ctx, rule.action === 'budget_up' ? rule.pct : -rule.pct, actor, { log: { rule: rule.id } });
            if (!r.success) for (const cid of t.users) await send(t, cid, `${head}\n\n⚠️ ما اتنفذش: ${r.error}`, { plain: true }).catch(() => {});
          }
        } else {
          const key = t.storeContext({ ...ctx, ruleId: rule.id, ruleName: rule.name, ruleAction: rule.action, rulePct: rule.pct });
          const btn = rule.action === 'pause' ? '⏸ أوقفه' : `${rule.action === 'budget_up' ? '🚀 ارفع' : '💰 قلل'} ${rule.pct}%`;
          for (const cid of t.users) {
            await send(t, cid, `${head}\n\nتنفّذ؟`, { plain: true, reply_markup: { inline_keyboard: [[
              { text: `✅ ${btn}`, callback_data: `rl:${key}` }, { text: '❌ تجاهل', callback_data: 'cancel' }]] } }).catch(() => {});
          }
        }
      } catch (err) { t.log.error(`Rule ${rule.name} failed`, err); }
    }
  }
  if (fired) t.log.info(`Rules fired: ${fired}`);
  return { fired };
}

// تنفيذ قاعدة بعد التأكيد من Telegram
async function applyConfirmed(t, ctx, chatId) {
  const actor = { via: 'telegram', chatId: String(chatId) };
  const log = { log: { rule: ctx.ruleId } };
  if (ctx.ruleAction === 'pause') {
    const r = await actions.pause(t, ctx, actor, log);
    return `✅ اتوقف\n📑 ${r.newName}`;
  }
  const r = await actions.changeBudget(t, ctx, ctx.ruleAction === 'budget_up' ? ctx.rulePct : -ctx.rulePct, actor, log);
  if (!r.success) return `❌ ${r.error}`;
  return `✅ الميزانية اتغيرت\n📑 ${r.adsetName}\nمن ${Number(r.oldBudget).toFixed(0)} لـ ${Number(r.newBudget).toFixed(0)} ${t.currency}`;
}

module.exports = { TEMPLATES, TEMPLATE_GROUPS, OUTSIDE, inWindow, describeMode, CONDITIONS, ACTIONS, MAX_AUTO_UP, validateRule, conditionMet, evaluate, applyConfirmed, describeCondition, describeAction };
