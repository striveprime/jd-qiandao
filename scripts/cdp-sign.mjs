#!/usr/bin/env node
/**
 * jd-qiandao · CDP 模式（默认路径）
 *
 * 与 sign.mjs 的区别（很重要，关系到登录态能不能活过第二天）：
 *
 *   sign.mjs   由 Playwright 自己拉起 Chrome、用 profile 副本
 *              → 每次都是一台"新设备"：UA 一样，但指纹、扩展、GPU、缓存全变
 *              → 京东判定为异地/异设备登录，**第二天就把会话注销**
 *
 *   本脚本     Chrome 由系统自己启动（scripts/start-chrome.sh），我们只用 CDP 连上去
 *              登录也在这个窗口里完成 → 指纹、profile、缓存都是同一台机器上的稳定身份
 *              → 会话能长期存活
 *
 * 前置：先跑 scripts/start-chrome.sh（会 `open -na "Google Chrome"` 带调试端口启动），
 *       第一次在里面手动登录京东，之后每天直接用。
 *
 * 用法：
 *   node scripts/cdp-sign.mjs login      # 打开 jd.com 停在登录页，等你登录（最多 --wait 分钟）
 *   node scripts/cdp-sign.mjs status     # 只读：签到状态 / 连签 / 京豆余额
 *   node scripts/cdp-sign.mjs sign       # 签到（幂等）
 *   node scripts/cdp-sign.mjs interact   # 互动中心签到
 *   node scripts/cdp-sign.mjs all        # 首页签到 + 互动中心签到
 *
 * 选项：
 *   --port=9222      CDP 端口
 *   --dry            只读演练，不点击
 *   --retry=3        降级自动刷新次数
 *   --via=bean       强制走京豆频道的签到组件
 *   --wait=10        login 模式最多等几分钟
 *   --keep-tab       跑完不关自己开的标签页（方便人工核对）
 *
 * 退出码：0 正常；1 业务失败；2 参数错误；3 连不上调试端口
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const PW = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(PW);

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith('--')) || 'status';
const opt = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const flag = (n) => argv.includes(`--${n}`);

const PORT = opt('port', process.env.JD_CDP_PORT || '9222');
const RETRY = Number(opt('retry', '3'));
const DRY = flag('dry');
const KEEP_TAB = flag('keep-tab');

const log = (...a) => console.error(...a);
const out = (o) => console.log(JSON.stringify(o, null, 1));

if (!['status', 'sign', 'interact', 'all', 'login'].includes(cmd)) {
  console.error(`未知命令：${cmd}`);
  process.exit(2);
}

// ---------- 连上已经在跑的 Chrome ----------
const ENDPOINT = `http://127.0.0.1:${PORT}`;

async function attach(tries = 15) {
  let last = null;
  for (let i = 1; i <= tries; i++) {
    try {
      return await chromium.connectOverCDP(ENDPOINT, { timeout: 8000 });
    } catch (e) {
      last = e;
      if (i === 1) log(`  等待 CDP ${ENDPOINT} …`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  out({
    ok: false,
    error: 'CDP_UNREACHABLE',
    endpoint: ENDPOINT,
    hint:
      '连不上调试端口。先跑 scripts/start-chrome.sh 让 Chrome 自己带端口启动；' +
      '如果 Chrome 已经在运行但没带端口，需要先完全退出 Chrome 再跑该脚本。' +
      `底层错误：${String(last && last.message).slice(0, 160)}`,
  });
  process.exit(3);
}

const browser = await attach();
const ctx = browser.contexts()[0];
if (!ctx) {
  out({ ok: false, error: 'NO_CONTEXT', hint: '调试端口连上了但没有浏览器上下文' });
  process.exit(3);
}

// 自己开一个标签页干活，不动用户正在看的那些
const page = await ctx.newPage();
page.setDefaultTimeout(25000);
log(`已连上 ${ENDPOINT}（浏览器版本 ${browser.version()}）`);

// ---------- 接口旁听：状态以接口为准，DOM 只用来点 ----------
const api = {};
page.on('response', async (res) => {
  const m = res.url().match(/functionId=([a-zA-Z_]+)/);
  if (!m) return;
  if (!/^pc_interact_|^BEAN_BALANCE/.test(m[1])) return;
  if (!/json/.test(res.headers()['content-type'] || '')) return;
  try {
    const j = JSON.parse(await res.text());
    if (j && j.success !== false) api[m[1]] = j;
  } catch {}
});

const DEGRADE_RE =
  /前方拥堵|内容太火爆|服务器开小差|当前页面异常|请稍后再试|系统繁忙|网络异常|加载失败|稍后重试|请求失败/;
const DRAWER = '.pc-component-drawer-open';

function snapshot() {
  const sign = api.pc_interact_querySignDetail?.data || null;
  const acct = api.pc_interact_queryMyAccountInfo?.data || null;
  const list = api.pc_interact_queryInteractiveInfo?.data?.assignmentDetailList || [];
  const signedDays = sign?.signInfoPeerDayList || [];
  const todayRec = signedDays.find((d) => d.signStatus === 1 && d.signDate);
  return {
    beans: acct?.jingDouTotalAmount ?? null,
    sign: {
      known: !!sign,
      signedToday: !!sign?.completionFlag,
      signedInDays: sign?.signedInDays ?? null,
      cycleDays: sign?.signCycleDays ?? null,
      todayReward: todayRec?.rewardInfo?.quantity ?? null,
      days: signedDays.map((d) => ({
        date: d.signDate,
        signed: d.signStatus === 1,
        reward: d.rewardInfo?.quantity ?? null,
      })),
    },
    // 只读展示，不参与任何点击（任务模块已在 1.1.0 移除）
    tasks: list.map((t) => ({
      name: t.assignmentName,
      limit: t.assignmentTimesLimit,
      done: t.completionCnt,
      finished: t.completionFlag,
    })),
    degrade: null,
  };
}

const bodyText = () =>
  page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');

const scopeText = (sel) =>
  page
    .evaluate((s) => {
      const el = s ? document.querySelector(s) : document.body;
      return el ? el.innerText : '';
    }, sel)
    .catch(() => '');

/**
 * 异常自愈：只看指定模块的文案，命中降级就点页面自带的「刷新」，
 * 没有就整页重载；最多 RETRY 次。
 */
async function recover(sel = null, tries = RETRY) {
  for (let i = 1; i <= tries; i++) {
    const txt = sel ? await scopeText(sel) : await bodyText();
    const hit = txt.match(DEGRADE_RE);
    if (!hit) return true;
    log(`  ⟳ 检测到「${hit[0]}」，自动刷新（第 ${i}/${tries} 次）`);
    const clicked = await page
      .evaluate(() => {
        const b = [...document.querySelectorAll('button,a,div,span')].find(
          (e) => (e.textContent || '').trim() === '刷新' && e.offsetParent !== null
        );
        if (!b) return false;
        b.click();
        return true;
      })
      .catch(() => false);
    if (!clicked) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(3000 + i * 1500);
  }
  const t = sel ? await scopeText(sel) : await bodyText();
  return !DEGRADE_RE.test(t);
}

/** 打开首页京豆抽屉。每次进页面先清接口缓存，URL 带时间戳绕缓存 */
async function openDrawer() {
  for (let attempt = 1; attempt <= RETRY + 1; attempt++) {
    delete api.pc_interact_queryInteractiveInfo;
    delete api.pc_interact_querySignDetail;
    delete api.pc_interact_queryMyAccountInfo;

    await page
      .goto(`https://www.jd.com/?t=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
      .catch(() => {});
    await page.waitForTimeout(2500 + attempt * 800);
    if (/passport\.jd\.com/.test(page.url())) throw new Error('NOT_LOGGED_IN');

    const guest = await page.evaluate(() =>
      /你好[，,]?\s*请登录|免费注册/.test(
        (document.querySelector('.link-user, #ttbar-login, .header') || document.body).innerText
      )
    );
    if (guest) throw new Error('NOT_LOGGED_IN');

    const entry = await page.waitForSelector('.checkin_entry, #checkin_entry', { timeout: 15000 }).catch(() => null);
    if (!entry) {
      const txt = await bodyText();
      if (/当前页面异常|切换账号/.test(txt)) {
        log('  ⟳ 首页报「当前页面异常」，刷新');
        await recover(null);
        continue;
      }
      log(`  ⟳ 首页签到入口没加载出来，重试（${attempt}/${RETRY + 1}）`);
      continue;
    }

    // 用 locator.click（真实鼠标事件），不用 el.click
    await page
      .locator('.checkin_entry, #checkin_entry')
      .first()
      .click({ timeout: 10000 })
      .catch(async () => {
        await page.evaluate(() => {
          const el = document.querySelector('.checkin_entry, #checkin_entry');
          if (el) el.click();
        });
      });

    const ok = await page.waitForSelector('.task-row, .sign-in-panel', { timeout: 15000 }).catch(() => null);
    if (ok) {
      await page.waitForTimeout(1200);
      await recover(DRAWER);
      return;
    }
    log(`  ⟳ 抽屉没打开，重试（${attempt}/${RETRY + 1}）`);
  }
  throw new Error('DRAWER_NOT_OPEN');
}

/** 京豆频道兜底签到（证据较弱：只认余额变化） */
async function signViaBeanPage() {
  await page.goto('https://bean.jd.com/myJingBean/list', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(4500);

  const read = () =>
    page.evaluate(() => {
      const c = document.querySelector('#bean-sign-component');
      return {
        found: !!c,
        text: c ? c.innerText.replace(/\n+/g, '|') : '',
        btn: !!c?.querySelector('.btn'),
        beans:
          Number((document.querySelector('.my-card-bean-num')?.textContent || '').replace(/[^\d]/g, '')) || null,
      };
    });

  let s = await read();
  if (!s.found) return { ok: false, reason: '京豆页没有签到组件' };
  if (DEGRADE_RE.test(s.text)) {
    await recover('#bean-sign-component');
    s = await read();
    if (DEGRADE_RE.test(s.text)) return { ok: false, reason: '京豆页签到组件同样降级' };
  }
  if (!s.btn) return { ok: false, reason: '签到组件没有可点的按钮（可能今天已签）', state: s };
  if (DRY) return { dry: true, via: 'bean', state: s };

  const beforeBeans = s.beans;
  await page.locator('#bean-sign-component .btn').first().click({ timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(4000);
  const after = await read();
  const ok = beforeBeans !== null && after.beans !== null && after.beans > beforeBeans;
  return {
    ok,
    via: 'bean',
    verified: ok ? 'balance' : 'none',
    reason: ok ? null : '京豆余额未变化，无法确认到账（请人工看一眼）',
    beforeBeans,
    afterBeans: after.beans,
  };
}

/** 签到（幂等） */
async function doSign() {
  const forceBean = opt('via', '') === 'bean';
  const st = snapshot();
  if (st.sign.signedToday && !forceBean) {
    return { ok: true, skipped: true, reason: '今日已签到', reward: st.sign.todayReward };
  }
  if (forceBean) return await signViaBeanPage();
  if (DRY) return { dry: true, via: 'drawer', action: '点击签到按钮' };

  const label = await page.evaluate(() => {
    const b = document.querySelector('.sign-in-panel__action');
    return b ? b.textContent.trim() : null;
  });
  if (/已领取|已签到|已完成/.test(label || '')) {
    return { ok: true, skipped: true, reason: `按钮已是「${label}」` };
  }

  const clicked = await page
    .locator('.sign-in-panel__action')
    .first()
    .click({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  if (!clicked) {
    log('  ⟳ 抽屉签到按钮缺失，改走京豆频道组件');
    return await signViaBeanPage();
  }
  await page.waitForTimeout(3500);
  await recover(DRAWER);

  await openDrawer();
  const after = snapshot();
  return {
    ok: after.sign.signedToday,
    label,
    reward: after.sign.todayReward,
    signedInDays: after.sign.signedInDays,
    beans: after.beans,
  };
}

/** 互动中心签到 */
async function doInteract() {
  await page.goto('https://interact.jd.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(4500);

  const read = () =>
    page.evaluate(() => {
      const c = document.querySelector('#bean-sign-component');
      const t = document.body.innerText;
      return {
        found: !!c,
        congest: /前方拥堵/.test(t),
        prev: c?.querySelector('.node.prev .text')?.textContent?.trim() || null,
        cur: c?.querySelector('.node.current .text')?.textContent?.trim() || null,
        btn: !!c?.querySelector('.btn'),
        beans: document.querySelector('.num-unit')?.textContent?.trim() || null,
      };
    });

  let s = await read();
  for (let i = 0; i < RETRY && s.congest && !s.btn; i++) {
    log(`  ⟳ 互动中心签到组件降级，刷新（${i + 1}/${RETRY}）`);
    await recover('#bean-sign-component');
    await page.waitForTimeout(2500);
    s = await read();
  }

  if (!s.found) return { ok: false, reason: '互动中心未找到签到组件' };
  if (s.congest) {
    return {
      ok: false,
      reason: '签到组件降级（前方拥堵），刷新与重载均无效',
      beans: s.beans,
    };
  }
  if (DRY) return { dry: true, state: s };

  await page.locator('#bean-sign-component .btn').first().click({ timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(4000);
  const after = await read();
  return { ok: after.cur === '已签' || !after.btn, state: s, after };
}

/** 打开 jd.com 等你登录。不代填、不点验证码 */
async function waitLogin() {
  const timeoutMin = Number(opt('wait', '10'));
  await page.goto('https://www.jd.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  log(`  标签页已打开，请在**这个 Chrome 窗口**里登录京东。最多等 ${timeoutMin} 分钟。`);
  const until = Date.now() + timeoutMin * 60000;
  let last = '';
  while (Date.now() < until) {
    const st = await page
      .evaluate(() => {
        const t = (document.body || {}).innerText || '';
        return {
          guest: /你好[，,]?\s*请登录|免费注册/.test(t),
          entry: !!document.querySelector('.checkin_entry, #checkin_entry'),
        };
      })
      .catch(() => ({ guest: true, entry: false }));
    if (!st.guest && st.entry) {
      log('  ✓ 检测到已登录');
      return { ok: true, url: page.url() };
    }
    const now = st.guest ? 'still-guest' : 'entry-missing';
    if (now !== last) {
      log(`  … 等待登录（${now}）`);
      last = now;
    }
    await page.waitForTimeout(3000);
  }
  return { ok: false, reason: `等了 ${timeoutMin} 分钟仍未检测到登录` };
}

// ---------- 主流程 ----------
let code = 0;
try {
  const report = {
    cmd,
    via: 'cdp',
    endpoint: ENDPOINT,
    dry: DRY,
    at: new Date().toLocaleString('zh-CN'),
  };

  if (cmd === 'login') {
    report.login = await waitLogin();
  } else if (cmd === 'interact') {
    report.interact = await doInteract();
  } else {
    await openDrawer();
    const st = snapshot();
    report.before = st;
    if (!st.sign.known) report.warning = '签到接口未返回状态，页面可能已降级';

    if (cmd === 'sign' || cmd === 'all') report.sign = await doSign();
    if (cmd === 'all') report.interact = await doInteract();
    if (cmd === 'status') report.status = st;
  }

  if (cmd !== 'login' && !KEEP_TAB) await page.close().catch(() => {});
  out(report);
} catch (e) {
  const msg = String(e.message || e);
  if (/NOT_LOGGED_IN/.test(msg)) {
    out({
      ok: false,
      error: 'NOT_LOGGED_IN',
      hint:
        '这个 Chrome profile 里没有有效登录态。请跑 `node scripts/cdp-sign.mjs login`，' +
        '在弹出的标签页里手动登录（验证码/滑块你自己操作），登录完再跑签到。',
    });
  } else if (/DRAWER_NOT_OPEN/.test(msg)) {
    out({ ok: false, error: 'DRAWER_NOT_OPEN', hint: '首页签到抽屉没打开，多半是降级或被风控；稍后重试' });
  } else {
    out({ ok: false, error: msg.slice(0, 400), url: page.url() });
  }
  code = 1;
} finally {
  // 注意：这里**不能**调 browser.close()。
  // 通过 connectOverCDP 拿到的 Browser，close() 会把对端浏览器一起关掉，
  // 等于把用户正在用的 Chrome 整个退出。进程直接退出即可，socket 自然断开。
}
process.exit(code);
