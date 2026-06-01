#!/usr/bin/env node
/**
 * fw — 把 Git 仓库的提交历史变成竞技场文字游戏。
 *
 * 用法：
 *   fw                        启动交互模式（提示输入仓库路径）
 *   fw --repo <path>          指定仓库路径
 *   fw --refresh              强制刷新缓存数据
 *   fw --leaderboard          直接打印排行榜（非交互）
 *   fw --detail <name>        查看某个贡献者详情
 *   fw --battle <name>        快速模拟一场对战（默认自己 vs 指定对手）
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { execSync } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";

// ─── CLI 参数解析 ──────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const flags = parseFlags(args);

function parseFlags(argv) {
  const result = { repo: null, cacheDir: null, refresh: false, leaderboard: false, detail: null, battle: null, help: false };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--repo" || a === "-r") { result.repo = argv[++i]; }
    else if (a === "--cache-dir") { result.cacheDir = argv[++i]; }
    else if (a === "--refresh" || a === "-f") { result.refresh = true; }
    else if (a === "--leaderboard" || a === "-l") { result.leaderboard = true; }
    else if (a === "--detail" || a === "-d") { result.detail = argv[++i]; }
    else if (a === "--battle" || a === "-b") {
      const first = argv[++i];
      if (argv[i + 1] && !argv[i + 1].startsWith("-")) {
        result.battle = [first, argv[++i]];
      } else {
        result.battle = [first];
      }
    }
    else if (a === "--help" || a === "-h") { result.help = true; }
    else if (i === 0 && !a.startsWith("-")) { result.repo = a; }
    i++;
  }
  return result;
}

if (flags.help) {
  console.log(`
fw — Git 贡献者竞技场文字游戏

用法: fw [选项] [仓库路径]

选项:
  -r, --repo <path>    指定 git 仓库路径（默认当前目录）
  -f, --refresh        强制刷新缓存数据
  -l, --leaderboard    只打印排行榜，不进入交互模式
  -d, --detail <name>  查看某个贡献者的详细属性
  -b, --battle <name>   快速模拟对战（默认自己 vs 指定对手）
  -b, --battle <a> <b>  指定双方对战
  -h, --help           显示帮助

示例:
  fw                       # 交互模式（提示输入仓库路径）
  fw -l                    # 只打印排行榜
  fw -d "Mario"            # 查看 Mario 的属性
  fw -b "Alice" "Bob"      # Alice vs Bob 对战
  fw -r ~/my-project -f          # 指定本地仓库，强制刷新
  fw -r https://github.com/user/repo.git  # 远程仓库
`);
  process.exit(0);
}

// ─── 当前用户 ──────────────────────────────────────────────────────────────

/** 获取当前仓库配置的 git 用户名 */
function getCurrentGitUser() {
  try {
    return execSync("git config user.name", { cwd: repoPath, encoding: "utf-8" }).trim();
  } catch {
    return null;
  }
}

// ─── 仓库定位与缓存 ────────────────────────────────────────────────────────

const cacheDir = flags.cacheDir || join(homedir(), ".fw");
let repoPath = resolveRepoPath(flags.repo || process.cwd());

function hashPath(p) { return createHash("md5").update(p).digest("hex").slice(0, 12); }
let cacheFile = join(cacheDir, `${hashPath(repoPath)}.json`);

/** 校验路径是否是 git 仓库 */
function isGitRepo(path) {
  try {
    execSync("git rev-parse --git-dir", { cwd: path, encoding: "utf-8", stdio: "ignore" });
    return true;
  } catch { return false; }
}

/** 加载角色数据：优先读缓存，缓存未命中或 --refresh 时重新收集 */
function loadCharacters() {
  if (!flags.refresh && existsSync(cacheFile)) {
    return computeCharacters(JSON.parse(readFileSync(cacheFile, "utf-8")));
  }
  const raw = collectGitData(repoPath);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cacheFile, JSON.stringify(raw, null, 2), "utf-8");
  return computeCharacters(raw);
}

// ─── 数据收集（纯 Node.js + git CLI）────────────────────────────────────────

/** 从指定仓库收集所有贡献者的提交统计 */
function collectGitData(repoPath) {
  const git = (cmd) => execSync(cmd, { cwd: repoPath, encoding: "utf-8", maxBuffer: 100 * 1024 * 1024, timeout: 60_000 });

  console.error(`正在分析 ${basename(repoPath)} 的 git 历史...`);

  // 一次 git log 拉取所有需要的字段：作者、unix 时间戳、小时
  const log = git(`git log --format='%an|%at|%ad' --date='format:%H'`);
  const lines = log.trim().split("\n");

  // 收集数据：每个作者累计提交数、时间跨度、24 小时分布
  const stats = {};
  const botPattern = /\[bot\]|\[bot\]/; // 过滤 bot 提交

  for (const line of lines) {
    if (!line) continue;
    const [author, tsStr, hourStr] = line.split("|");
    if (botPattern.test(author)) continue;

    const ts = Number(tsStr);
    const hour = Number(hourStr);

    if (!stats[author]) {
      stats[author] = {
        commits: 0, firstTs: ts, lastTs: ts,
        night: 0, morning: 0, work: 0, evening: 0,
      };
    }
    const s = stats[author];
    s.commits++;
    if (ts < s.firstTs) s.firstTs = ts;
    if (ts > s.lastTs) s.lastTs = ts;

    // 时段分类：深夜 0-6 / 清晨 6-9 / 工作 9-18 / 晚间 18-24
    if (hour < 6) s.night++;
    else if (hour < 9) s.morning++;
    else if (hour < 18) s.work++;
    else s.evening++;
  }

  // 计算活跃天数
  for (const s of Object.values(stats)) {
    s.spanDays = Math.max(1, Math.floor((s.lastTs - s.firstTs) / 86400));
  }

  console.error(`  完成：${Object.keys(stats).length} 名贡献者，${lines.length} 次提交`);
  return stats;
}

// ─── 角色计算引擎 ──────────────────────────────────────────────────────────

/** 段位定义：王者 → 钻石 → 铂金 → 黄金 → 白银 → 青铜 */
const TIERS = [
  { name: "王者", icon: "👑", pct: 0.05 },
  { name: "钻石", icon: "💎", pct: 0.15 },
  { name: "铂金", icon: "🏆", pct: 0.30 },
  { name: "黄金", icon: "🥇", pct: 0.50 },
  { name: "白银", icon: "🥈", pct: 0.75 },
  { name: "青铜", icon: "🥉", pct: 1.00 },
];

/** 特殊称号：满足条件自动获得 */
const TITLES = [
  { id: "night_knight", name: "暗夜骑士", desc: "深夜王者，月光中的编码者",      check: (s) => s.nightPct >= 30 },
  { id: "dawn_blade",  name: "破晓之刃", desc: "清晨的第一行代码由你书写",        check: (s) => s.morningPct >= 15 },
  { id: "code_machine", name: "代码机器", desc: "提交量碾压众生",                 check: (s) => s.commits >= 100 },
  { id: "veteran",      name: "远古战魂", desc: "从项目初期就活跃至今",            check: (s) => s.spanDays >= 200 },
  { id: "sprinter",     name: "闪电突袭", desc: "短时间内爆发式贡献",             check: (s) => s.density >= 2.0 },
  { id: "overtime",     name: "加班战神", desc: "工作时段疯狂输出",                check: (s) => s.workPct >= 60 },
];

/**
 * 核心计算：原始 git 统计 → 角色属性（得分、段位、称号、战斗数值）
 */
function computeCharacters(rawStats) {
  const chars = [];

  for (const [name, s] of Object.entries(rawStats)) {
    // ── 基础指标 ──
    const total = s.night + s.morning + s.work + s.evening;
    const commits = s.commits || total;
    const spanDays = s.spanDays || 1;
    const density = commits / spanDays;

    // 各时段占比（百分比）
    const nightPct  = (s.night   / total) * 100;
    const morningPct = (s.morning / total) * 100;
    const workPct   = (s.work    / total) * 100;
    const eveningPct = (s.evening / total) * 100;

    // ── 综合得分：提交数是核心，资历、密度加成 ──
    // 密度使用 ≥7 天有效活跃天数，防止"单日战士"虚高
    const effectiveSpan = Math.max(7, spanDays);
    const effectiveDensity = commits / effectiveSpan;

    let score = 0;
    score += commits * 10;
    score += spanDays * 0.5;
    score += effectiveDensity * 100;
    // 暗夜加成：深夜占比 ≥30% 额外乘 1.15
    if (nightPct >= 30) score *= 1.15;

    // ── 称号判定 ──
    const titles = TITLES.filter((t) =>
      t.check({ commits, spanDays, density, nightPct, morningPct, workPct, eveningPct })
    );

    // ── 战斗属性 ──
    const battleStats = deriveBattleStats(commits, spanDays, density, nightPct);

    chars.push({
      name,
      commits,
      spanDays,
      density:    Math.round(density * 100) / 100,
      nightPct:   Math.round(nightPct),
      morningPct: Math.round(morningPct),
      workPct:    Math.round(workPct),
      eveningPct: Math.round(eveningPct),
      score:      Math.round(score),
      titles,
      stats:      battleStats,
    });
  }

  // 按得分降序
  chars.sort((a, b) => b.score - a.score);

  // 分配段位
  const total = chars.length;
  for (let i = 0; i < chars.length; i++) {
    const percentile = (i + 1) / total;
    for (const tier of TIERS) {
      if (percentile <= tier.pct) { chars[i].tier = tier; break; }
    }
    chars[i].rank = i + 1;
  }

  return chars;
}

/** 从 git 数据派生战斗属性 */
function deriveBattleStats(commits, spanDays, density, nightPct) {
  const hp  = clamp(50, 999, Math.round(50 + Math.sqrt(commits) * 15));
  const atk = clamp(10, 200, Math.round(10 + density * 80));
  const def = clamp(5,  100, Math.round(5 + Math.log2(spanDays + 1) * 12));
  const spd = clamp(5,  100, Math.round(10 + nightPct * 1.5));
  return { hp, atk, def, spd };
}

function clamp(min, max, val) { return Math.max(min, Math.min(max, val)); }

// ─── 终端渲染工具 ──────────────────────────────────────────────────────────

const C = {
  reset:   "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  red:     "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m",
  blue:    "\x1b[34m", magenta: "\x1b[35m", cyan: "\x1b[36m", white: "\x1b[37m",
};

const color = (text, code) => `${code}${text}${C.reset}`;
const clear = () => process.stdout.write("\x1b[2J\x1b[H");

/** 渲染属性条（████░░░） */
function bar(value, max, width, col) {
  const filled = Math.round((value / max) * width);
  return color("█".repeat(filled) + "░".repeat(width - filled), col);
}

/** 血量百分比条（战斗中） */
function healthBar(hp, max) {
  const pct = Math.max(0, Math.min(1, hp / max));
  const w = 12, filled = Math.round(pct * w);
  let col = C.green;
  if (pct < 0.3) col = C.red; else if (pct < 0.6) col = C.yellow;
  return color(`[${"█".repeat(filled)}${"░".repeat(w - filled)}] ${Math.round(pct * 100)}%`, col);
}

// ─── 一键模式输出 ──────────────────────────────────────────────────────────

/** 非交互：打印排行榜 */
function printLeaderboard(chars, limit = 30) {
  console.log(color(`\n  📊 段位排行榜 — ${repoPath}\n`, C.bold + C.yellow));
  console.log(`  ${color("排名  段位        战士                    得分      提交   活跃天  密度", C.dim)}`);
  console.log(`  ${"─".repeat(75)}`);

  for (const c of chars.slice(0, limit)) {
    const tierStr = `${c.tier.icon} ${color(c.tier.name.padEnd(4), C.bold)}`;
    const rankStr = color(String(c.rank).padStart(3), C.dim);
    const nameStr = color(c.name.slice(0, 22).padEnd(22), c.rank <= 3 ? C.yellow : C.white);
    const scoreStr = color(String(c.score).padStart(7), C.green);
    const commitStr = String(c.commits).padStart(5);
    const spanStr   = String(c.spanDays).padStart(5);
    const denseStr  = String(c.density).padStart(6);
    console.log(`  ${rankStr}  ${tierStr}  ${nameStr} ${scoreStr}  ${commitStr}  ${spanStr}  ${denseStr}`);
  }
  console.log("");
}

/** 非交互：打印单个角色详情 */
function printDetail(chars, query) {
  const matches = chars.filter((c) => c.name.toLowerCase().includes(query.toLowerCase()));
  if (matches.length === 0) {
    console.log(`未找到匹配 "${query}" 的贡献者`);
    return;
  }
  // 有多个匹配时取最相似（得分最高）的那个
  matches.sort((a, b) => b.score - a.score);
  const c = matches[0];
  const s = c.stats;

  console.log(color(`\n  ${c.tier.icon} ${c.name}  ${color(c.tier.name, C.bold)}  第${c.rank}名  得分: ${color(String(c.score), C.green)}`, C.yellow));
  console.log(`  提交: ${c.commits}  活跃: ${c.spanDays}天  密度: ${c.density}/天`);
  console.log(`  深夜: ${c.nightPct}%  清晨: ${c.morningPct}%  工作: ${c.workPct}%  晚间: ${c.eveningPct}%`);
  console.log(`  ${color("❤️ ", C.red)}HP:${bar(s.hp, 999, 15, C.red)} ${s.hp}  ${color("⚔️ ", C.red)}ATK:${bar(s.atk, 200, 15, C.yellow)} ${s.atk}  ${color("🛡️ ", C.blue)}DEF:${bar(s.def, 100, 15, C.blue)} ${s.def}  ${color("💨", C.green)}SPD:${bar(s.spd, 100, 15, C.green)} ${s.spd}`);
  if (c.titles.length) {
    console.log(`  称号: ${c.titles.map((t) => color("★" + t.name, C.magenta)).join("  ")}`);
  }
  console.log("");
}

/** 非交互：快速对战并打印结果。只传一个名字时，默认另一方为当前 git 用户。 */
function quickBattle(chars, arg1, arg2) {
  const find = (q) => {
    const m = chars.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()));
    m.sort((a, b) => b.score - a.score);
    return m[0];
  };

  let a, b;
  if (arg2) {
    a = find(arg1);
    b = find(arg2);
    if (!a) { console.log(`未找到 "${arg1}"`); return; }
    if (!b) { console.log(`未找到 "${arg2}"`); return; }
  } else {
    const me = getCurrentGitUser();
    a = chars.find((c) => c.name === me);
    if (!a) { console.log(`当前 git 用户 "${me}" 不在提交历史中，无法自动选择`); return; }
    b = find(arg1);
    if (!b) { console.log(`未找到 "${arg1}"`); return; }
  }

  const result = runBattle(a, b);
  console.log(color(`\n  ⚔️  ${a.tier.icon} ${a.name}  VS  ${b.tier.icon} ${b.name}  ⚔️\n`, C.bold + C.yellow));

  // 根据日志逐条扣血，追踪双方当前血量
  let hpA = a.stats.hp, hpB = b.stats.hp;
  const hpA0 = hpA, hpB0 = hpB;
  const iconA = a.tier.icon, iconB = b.tier.icon;

  for (let i = 0; i < result.log.length; i++) {
    const entry = result.log[i];
    const roundStr = color(`回合${String(i + 1).padStart(2)}`, C.dim);
    const attIcon = entry.attacker === a.name ? iconA : iconB;
    const defIcon = entry.defender === a.name ? iconA : iconB;
    const attStr = color(entry.attacker.slice(0, 14).padEnd(14), C.yellow);
    const skillStr = entry.skill.slice(0, 18).padEnd(18);
    const defStr = color(entry.defender.slice(0, 14).padEnd(14), C.white);
    const dmgStr = entry.crit ? color(`💥${entry.dmg} 暴击！`, C.bold + C.red) : color(`${entry.dmg}`, C.red);

    // 防守方扣血
    if (entry.defender === a.name) {
      hpA = Math.max(0, hpA - entry.dmg);
      console.log(`  ${roundStr}  ${attIcon} ${attStr} → ${skillStr} → ${defIcon} ${defStr} ${dmgStr} ${healthBar(hpA, hpA0)}`);
    } else {
      hpB = Math.max(0, hpB - entry.dmg);
      console.log(`  ${roundStr}  ${attIcon} ${attStr} → ${skillStr} → ${defIcon} ${defStr} ${dmgStr} ${healthBar(hpB, hpB0)}`);
    }
    if (entry.taunt) {
      console.log(`         ${color("💬 " + entry.taunt, C.magenta)}`);
    }
  }

  console.log("");
  if (result.winner) {
    console.log(color(`  🏆 ${result.winnerIcon} ${result.winner} 获胜！（${result.rounds} 回合）`, C.bold + C.green));
  } else {
    console.log(color(`  🤝 不分胜负（${result.rounds} 回合上限）`, C.yellow));
  }
  console.log("");
}

// ─── 交互模式 ──────────────────────────────────────────────────────────────

async function interactiveMode(chars) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const prompt = (q) => new Promise((resolve) => rl.question(q, resolve));

  function showTitle() {
    clear();
    const repoName = basename(repoPath);
    console.log(color(`
  ╔══════════════════════════════════════════════╗
  ║        ⚔️   Git 竞技场 · 代码者的荣耀  ⚔️       ║
  ║           ${String(repoName).slice(0, 28).padEnd(28)}║
  ╚══════════════════════════════════════════════╝
`, C.cyan));
    console.log(color(`  共 ${chars.length} 名战士，从 ${chars[chars.length - 1]?.name || "?"} 到 ${chars[0]?.name || "?"}`, C.dim));
    console.log("");
  }

  async function mainMenu() {
    showTitle();
    console.log(`  ${color("1", C.yellow)}. 📊 排行榜`);
    console.log(`  ${color("2", C.yellow)}. 🔍 查看角色详情`);
    console.log(`  ${color("3", C.yellow)}. ⚔️  竞技场对战`);
    console.log(`  ${color("4", C.yellow)}. 🏅 称号殿堂`);
    console.log(`  ${color("5", C.yellow)}. 📖 规则说明`);
    console.log(`  ${color("6", C.yellow)}. 🔥 连胜竞技场`);
    console.log(`  ${color("s", C.yellow)}. 🔄 切换仓库`);
    console.log(`  ${color("q", C.yellow)}. 退出`);
    console.log("");

    const choice = (await prompt("  请选择 > ")).trim().toLowerCase();
    switch (choice) {
      case "1": await showLeaderboard(); break;
      case "2": await showCharacterDetail(); break;
      case "3": await battleArena(); break;
      case "4": await showTitleHall(); break;
      case "5": await showRules(); break;
      case "6": await streakArena(); break;
      case "s": rl.close(); return "switch";
      case "q":
        console.log(color("\n  荣耀永不灭，代码永流传。再见，战士。\n", C.green));
        rl.close();
        return "q";
      default:
        console.log(color("  无效选择", C.red));
    }
    const result = await mainMenu();
    if (result === "switch") return "switch";
  }

  async function showLeaderboard() { printLeaderboard(chars); console.log(`  ${color("按 Enter 返回", C.dim)}`); await prompt(""); }
  async function showTitleHall() { printTitleHall(chars); console.log(`\n  ${color("按 Enter 返回", C.dim)}`); await prompt(""); }

  async function showRules() {
    clear();
    console.log(color("\n  📖 规则说明\n", C.bold + C.cyan));
    console.log(`
  【段位计算】 综合得分 = 提交数×10 + 活跃天数×0.5 + 有效密度×100
              深夜占比 ≥30% → 暗夜加成 ×1.15
              按得分排名，百分比划分六段位：王者 → 钻石 → 铂金 → 黄金 → 白银 → 青铜

  【战斗属性】 HP  = √提交数  |  ATK = 活跃密度  |  DEF = 资历  |  SPD = 深夜加成

  【对战规则】 速度高者先手，攻击力 − 防御力 = 伤害
              15% 暴击率 (1.8×)，±30% 随机波动，最多 50 回合
              伤害 ≤ 对方最大生命 10% 时，被攻击者会无情嘲讽
`);
    console.log(`  ${color("按 Enter 返回", C.dim)}`);
    await prompt("");
  }

  async function showCharacterDetail() {
    clear();
    const q = (await prompt("  输入战士姓名（支持模糊匹配）> ")).trim();
    const matches = chars.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()));
    if (!matches.length) { console.log(color("  未找到", C.red)); await prompt("\n  按 Enter 返回"); return; }

    let char;
    if (matches.length === 1) { char = matches[0]; }
    else {
      console.log(color("\n  找到多个匹配：", C.yellow));
      matches.forEach((c, i) => console.log(`    ${i + 1}. ${c.name}`));
      const idx = Number(await prompt("  选择编号 > ")) - 1;
      char = matches[idx] || matches[0];
    }
    await showCharSheet(char);
  }

  async function showCharSheet(c) {
    clear();
    const s = c.stats;
    console.log(color(`\n  ╔══════════════════════════════════════════╗`, C.cyan));
    console.log(color(`  ║  ${c.tier.icon} ${c.name.slice(0, 30).padEnd(31)}║`, C.bold + C.yellow));
    console.log(color(`  ╚══════════════════════════════════════════╝`, C.cyan));
    console.log("");
    console.log(`  ${color("段位", C.dim)}: ${c.tier.icon} ${color(c.tier.name, C.bold)}  (第${c.rank}名)`);
    console.log(`  ${color("得分", C.dim)}: ${color(String(c.score), C.green)}`);
    console.log("");
    console.log(`  ${color("── Git 统计 ──", C.dim)}`);
    console.log(`  提交数: ${c.commits}    活跃天数: ${c.spanDays}    日均密度: ${c.density}`);
    console.log(`  深夜(0-6): ${c.nightPct}%  清晨(6-9): ${c.morningPct}%  工作(9-18): ${c.workPct}%  晚间(18-24): ${c.eveningPct}%`);
    console.log("");
    console.log(`  ${color("── 战斗属性 ──", C.dim)}`);
    console.log(`  ${color("❤️  HP", C.red)}:  ${bar(s.hp, 999, 20, C.red)}  ${s.hp}/999`);
    console.log(`  ${color("⚔️  ATK", C.red)}: ${bar(s.atk, 200, 20, C.yellow)} ${s.atk}/200`);
    console.log(`  ${color("🛡️  DEF", C.blue)}: ${bar(s.def, 100, 20, C.blue)} ${s.def}/100`);
    console.log(`  ${color("💨 SPD", C.green)}: ${bar(s.spd, 100, 20, C.green)} ${s.spd}/100`);
    console.log("");
    if (c.titles.length > 0) {
      console.log(`  ${color("── 称号 ──", C.dim)}`);
      for (const t of c.titles) {
        console.log(`  ${color("★", C.yellow)} ${color(t.name, C.bold + C.magenta)}: ${t.desc}`);
      }
    }
    console.log(`\n  ${color("按 Enter 返回", C.dim)}`);
    await prompt("");
  }

  async function battleArena() {
    clear();
    console.log(color("\n  ⚔️  竞技场 · 模拟对战\n", C.bold + C.red));

    const me = getCurrentGitUser();
    let p1 = chars.find((c) => c.name === me);

    if (!p1) {
      console.log(color(`  当前 git 用户 "${me || "?"}" 不在提交历史中`, C.yellow));
      const pick = async (label) => {
        const q = (await prompt(`  ${label}战士姓名 > `)).trim().toLowerCase();
        const found = chars.filter((c) => c.name.toLowerCase().includes(q));
        if (!found.length) { console.log(color("  未找到", C.red)); return pick(label); }
        if (found.length > 1) {
          found.sort((a, b) => b.score - a.score);
          console.log(color(`  匹配到: ${found[0].name}`, C.dim));
        }
        return found[0];
      };
      p1 = await pick("挑战者 ");
    } else {
      console.log(color(`  默认挑战者: ${p1.tier.icon} ${p1.name}  (当前 git 用户)`, C.dim));
    }

    const pick = async (label) => {
      const q = (await prompt(`  ${label}战士姓名 > `)).trim().toLowerCase();
      const found = chars.filter((c) => c.name.toLowerCase().includes(q));
      if (!found.length) { console.log(color("  未找到", C.red)); return pick(label); }
      if (found.length > 1) {
        found.sort((a, b) => b.score - a.score);
        console.log(color(`  匹配到: ${found[0].name}`, C.dim));
      }
      return found[0];
    };

    const p2 = await pick("对手 ");
    if (p1.name === p2.name) { console.log(color("\n  不能自己打自己！", C.red)); await prompt("\n  按 Enter 返回"); return; }

    await simulateBattle(p1, p2);
    await prompt("\n  按 Enter 返回");
  }

  // ── 连胜竞技场 ──

  /** 事件池：每 5 连胜触发随机事件，影响当场属性 */
  const STREAK_EVENTS = [
    { name: "P0 线上事故", desc: "突然的生产事故！ATK -30% DEF -20%", atk: 0.7, def: 0.8, hp: 1, spd: 1 },
    { name: "需求又变了", desc: "产品临时改需求... ATK -20% SPD -20%", atk: 0.8, def: 1, hp: 1, spd: 0.8 },
    { name: "咖啡续命", desc: "三倍浓缩咖啡！ATK +40%", atk: 1.4, def: 1, hp: 1, spd: 1 },
    { name: "代码评审通过", desc: "LGTM！DEF +40%", atk: 1, def: 1.4, hp: 1, spd: 1 },
    { name: "突然断网", desc: "VPN 挂了... SPD -50%", atk: 1, def: 1, hp: 1, spd: 0.5 },
    { name: "临时调休", desc: "睡了个好觉，HP +30%", atk: 1, def: 1, hp: 1.3, spd: 1 },
    { name: "键盘进水", desc: "机械键盘报废，ATK -40% SPD -30%", atk: 0.6, def: 1, hp: 1, spd: 0.7 },
    { name: "灵感爆发", desc: "凌晨 3 点的神来之笔！全属性 +20%", atk: 1.2, def: 1.2, hp: 1.2, spd: 1.2 },
  ];

  async function streakArena() {
    clear();
    console.log(color("\n  🔥 连胜竞技场 · 挑战不断\n", C.bold + C.red));

    // 选择玩家
    const me = getCurrentGitUser();
    let player = chars.find((c) => c.name === me);
    if (!player) {
      console.log(color(`  当前 git 用户 "${me || "?"}" 不在提交历史中`, C.yellow));
      const pick = async (label) => {
        const q = (await prompt(`  ${label}战士姓名 > `)).trim().toLowerCase();
        const found = chars.filter((c) => c.name.toLowerCase().includes(q));
        if (!found.length) { console.log(color("  未找到", C.red)); return pick(label); }
        if (found.length > 1) { found.sort((a, b) => b.score - a.score); }
        return found[0];
      };
      player = await pick("选择战士 ");
    } else {
      console.log(color(`  战士: ${player.tier.icon} ${player.name}`, C.dim));
    }

    console.log(color(`\n  对手随机生成，每 5 连胜触发随机事件。`, C.dim));
    console.log(color(`  准备好了吗？`, C.yellow));
    await prompt("\n  按 Enter 开始");

    let streak = 0;
    const fought = new Set();

    while (true) {
      // 选择随机对手
      const pool = chars.filter((c) => c.name !== player.name && !fought.has(c.name));
      if (pool.length === 0) { fought.clear(); } // 全打过了就重置
      const opponent = pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : chars.find((c) => c.name !== player.name);
      fought.add(opponent.name);

      clear();
      const streakStr = streak > 0 ? color(` 连胜: ${streak}`, C.yellow) : "";
      console.log(color(`\n  🔥 第 ${streak + 1} 场${streakStr}\n`, C.bold + C.red));
      console.log(`  ${player.tier.icon} ${color(player.name, C.yellow)}  VS  ${opponent.tier.icon} ${color(opponent.name, C.white)}`);

      // 事件触发
      let event = null;
      let boosted = null;
      if (streak > 0 && streak % 5 === 0) {
        event = STREAK_EVENTS[Math.floor(Math.random() * STREAK_EVENTS.length)];
        boosted = {
          ...player,
          stats: {
            hp:   Math.round(player.stats.hp  * event.hp),
            atk:  Math.round(player.stats.atk * event.atk),
            def:  Math.round(player.stats.def * event.def),
            spd:  Math.round(player.stats.spd * event.spd),
          },
        };
        console.log(color(`\n  ⚡ 事件：${event.name}`, C.magenta + C.bold));
        console.log(color(`  ${event.desc}`, C.dim));
        console.log("");
      }

      const p1 = boosted || player;
      const result = runBattle(p1, opponent);

      // 渲染战斗（简化版，一次输出）
      let hpP = p1.stats.hp, hpO = opponent.stats.hp;
      const maxP = p1.stats.hp, maxO = opponent.stats.hp;
      for (let i = 0; i < result.log.length; i++) {
        const entry = result.log[i];
        if (entry.defender === p1.name) {
          hpP = Math.max(0, hpP - entry.dmg);
        } else {
          hpO = Math.max(0, hpO - entry.dmg);
        }
        const roundStr = color(`回合${String(i + 1).padStart(2)}`, C.dim);
        const attStr = color(entry.attacker.slice(0, 14).padEnd(14), C.yellow);
        const skillStr = entry.skill.slice(0, 18).padEnd(18);
        const defStr = color(entry.defender.slice(0, 14).padEnd(14), C.white);
        const dmgStr = entry.crit
          ? color(`💥${entry.dmg} 暴击！`, C.bold + C.red)
          : color(`${entry.dmg}`, C.red);
        const bar = entry.defender === p1.name ? healthBar(hpP, maxP) : healthBar(hpO, maxO);
        console.log(`  ${roundStr}  ${attStr} → ${skillStr} → ${defStr} ${dmgStr} ${bar}`);
        if (entry.taunt) {
          console.log(`         ${color("💬 " + entry.taunt, C.magenta)}`);
        }
      }

      console.log("");

      // 判定胜负
      if (result.winner === player.name || result.winner === p1.name) {
        streak++;
        if (streak % 5 === 0) {
          console.log(color(`  ✅ 第 ${streak} 连胜！事件触发中...`, C.green + C.bold));
        } else {
          console.log(color(`  ✅ 胜利！连胜: ${streak}`, C.green));
        }
      } else {
        console.log(color(`  💀 败北！${opponent.tier.icon} ${opponent.name} 终结了你的 ${streak} 连胜`, C.red));
        break;
      }

      console.log("");
      const cont = (await prompt(`  继续挑战？(Enter 继续 / q 退出) > `)).trim().toLowerCase();
      if (cont === "q") break;
    }

    // 结算
    console.log("");
    if (streak >= 20) {
      console.log(color(`  🏆 传奇！${streak} 连胜，代码之神降临！`, C.bold + C.yellow));
    } else if (streak >= 10) {
      console.log(color(`  🥇 ${streak} 连胜！你是竞技场的传说！`, C.bold + C.yellow));
    } else if (streak >= 5) {
      console.log(color(`  🥈 ${streak} 连胜！实力不俗！`, C.yellow));
    } else {
      console.log(color(`  最终连胜: ${streak}`, C.dim));
    }
    await prompt("\n  按 Enter 返回");
  }

  // 主循环入口
  const exitCode = await mainMenu();
  return exitCode;
}

// ─── 战斗引擎 ──────────────────────────────────────────────────────────────

/** 技能名池 */
const SKILLS = [
  "万码归宗·force push", "合并心法·conflict 破", "凌波微步·rebase 连",
  "破剑式·重构斩", "左右互搏·PR 夹击", "斗转星移·Review 反制",
  "追风逐月·Hotfix", "一剑封喉·Branch 刺", "摘星手·Cherry-Pick",
  "万象归一·Squash 碾压", "弹指神通·git blame", "藏锋出鞘·Stash 袭",
  "万蛊噬心·Bug 投放", "天外飞仙·P0 一击", "挑筋断脉·测字诀",
  "乾坤挪移·去问产品", "泰山压顶·IE 重锤", "乱披风·需求变更斩",
  "轮回大法·回滚术", "九九归一·996 连打", "起死回生·热修复",
  "火眼金睛·Debug 凝视", "天罗地网·log 糊脸", "隐字诀·注释遁",
];

/** 伤害过低时被攻击者的嘲讽 */
const TAUNTS = [
  "就这？没吃饭？", "挠痒痒呢？", "你是在给我按摩吗？",
  "这伤害不如一个 warning", "console.log 都比你有输出",
  "建议回炉重写", "你的 ATK 是摆设？", "刮痧师傅好",
  "我奶奶写代码都比你打得疼", "需要我让一只手吗？",
];

/**
 * 执行一场战斗，返回完整日志。
 * 可用于交互模式（逐行渲染 + 暂停）或一键模式（一次性输出）。
 */
function runBattle(a, b) {
  const log = [];
  let hpA = a.stats.hp, hpB = b.stats.hp;
  let maxHpA = hpA, maxHpB = hpB;
  let attacker, defender, hpAtt, hpDef;
  let attName, defName;

  // 先手：速度高的一方
  if (a.stats.spd >= b.stats.spd) {
    [attacker, defender] = [a, b];
    [hpAtt, hpDef] = [hpA, hpB];
    [attName, defName] = [a.name, b.name];
  } else {
    [attacker, defender] = [b, a];
    [hpAtt, hpDef] = [hpB, hpA];
    [attName, defName] = [b.name, a.name];
  }

  let round = 0;
  while (hpAtt > 0 && hpDef > 0 && round < 50) {
    round++;
    const baseDmg = Math.max(1, attacker.stats.atk - defender.stats.def);
    const variance = 1 + (Math.random() * 0.6 - 0.3);
    const dmg = Math.round(baseDmg * variance);
    const crit = Math.random() < 0.15;
    const finalDmg = crit ? Math.round(dmg * 1.8) : dmg;
    const skill = SKILLS[Math.floor(Math.random() * SKILLS.length)];

    // 伤害低于防御方最大生命 10% 时触发嘲讽
    const defenderMaxHp = defender === a ? maxHpA : maxHpB;
    const taunt = finalDmg <= defenderMaxHp * 0.1
      ? TAUNTS[Math.floor(Math.random() * TAUNTS.length)] : null;

    hpDef = Math.max(0, hpDef - finalDmg);
    log.push({ attacker: attName, defender: defName, dmg: finalDmg, crit, skill, taunt });

    // 回合交替
    if (hpDef > 0) {
      [attacker, defender] = [defender, attacker];
      [hpAtt, hpDef] = [hpDef, hpAtt];
      [attName, defName] = [defName, attName];
    }
  }

  let winner = null, winnerIcon = null;
  if (hpAtt <= 0) { winner = defName; winnerIcon = defender.tier.icon; }
  else if (hpDef <= 0) { winner = attName; winnerIcon = attacker.tier.icon; }

  return { log, winner, winnerIcon, rounds: round };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 交互模式逐行渲染战斗 */
async function simulateBattle(a, b) {
  clear();
  console.log(color(`\n  ⚔️  ${a.tier.icon} ${a.name}  VS  ${b.tier.icon} ${b.name}  ⚔️\n`, C.bold + C.yellow));

  const result = runBattle(a, b);
  const firstLog = result.log[0];
  console.log(color(`  ${a.tier.icon} ${a.name} 先手出击！（速度 ${a.stats.spd} vs ${b.stats.spd}）\n`, C.cyan));

  let hpMap = { [a.name]: a.stats.hp, [b.name]: b.stats.hp };
  const maxMap = { [a.name]: a.stats.hp, [b.name]: b.stats.hp };

  for (let i = 0; i < result.log.length; i++) {
    const entry = result.log[i];
    hpMap[entry.defender] = Math.max(0, hpMap[entry.defender] - entry.dmg);

    const roundStr = color(`回合${String(i + 1).padStart(2)}`, C.dim);
    const attIcon = entry.attacker === a.name ? a.tier.icon : b.tier.icon;
    const defIcon = entry.defender === a.name ? a.tier.icon : b.tier.icon;
    const attStr = color(entry.attacker.slice(0, 14).padEnd(14), C.yellow);
    const skillStr = entry.skill.slice(0, 18).padEnd(18);
    const defStr = color(entry.defender.slice(0, 14).padEnd(14), C.white);
    const dmgStr = entry.crit
      ? color(`💥${entry.dmg} 暴击！`, C.bold + C.red)
      : color(`${entry.dmg}`, C.red);

    console.log(`  ${roundStr}  ${attIcon} ${attStr} → ${skillStr} → ${defIcon} ${defStr} ${dmgStr} ${healthBar(hpMap[entry.defender], maxMap[entry.defender])}`);
    if (entry.taunt) {
      console.log(`         ${color("💬 " + entry.taunt, C.magenta)}`);
    }

    await sleep(60); // 逐行动画间隔
  }

  console.log("");
  if (result.winner) {
    console.log(color(`  🏆 ${result.winnerIcon} ${result.winner} 获胜！（${result.rounds} 回合）`, C.bold + C.green));
  } else {
    console.log(color(`  🤝 不分胜负（${result.rounds} 回合上限）`, C.yellow));
  }
}

/** 称号殿堂 */
function printTitleHall(chars) {
  console.log(color("\n  🏅 称号殿堂\n", C.bold + C.magenta));
  for (const title of TITLES) {
    const holders = chars.filter((c) => c.titles.some((t) => t.id === title.id));
    console.log(color(`\n  ${title.name}`, C.bold + C.yellow));
    console.log(color(`  ${title.desc}`, C.dim));
    console.log(`  获得者 (${holders.length}人): ${holders.slice(0, 10).map((h) => h.name).join(", ")}${holders.length > 10 ? " ..." : ""}`);
  }
}

// ─── 远程仓库支持 ──────────────────────────────────────────────────────────

/** 判断输入是否是 git 远程 URL */
function isRemoteUrl(input) {
  return /^(https?:\/\/|git@|ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(input);
}

/**
 * 解析仓库路径。本地路径直接返回；远程 URL 先 clone 到缓存目录再返回。
 * 已 clone 过的仓库会 git fetch 更新。
 */
function resolveRepoPath(input) {
  if (!isRemoteUrl(input)) return resolve(input);

  const urlHash = createHash("md5").update(input).digest("hex").slice(0, 12);
  const cloneDir = join(cacheDir, "repos", urlHash);

  if (existsSync(join(cloneDir, ".git"))) {
    // 已有本地镜像，增量更新
    console.error(`  正在更新 ${input.slice(0, 40)}...`);
    try { execSync("git fetch --unshallow 2>/dev/null || git fetch", { cwd: cloneDir, encoding: "utf-8", stdio: "ignore", timeout: 60_000 }); } catch { /* ok */ }
    try { execSync("git reset --hard origin/HEAD", { cwd: cloneDir, encoding: "utf-8", stdio: "ignore" }); } catch { /* ok */ }
  } else {
    // 首次 clone
    console.error(`  正在克隆 ${input.slice(0, 40)}...`);
    mkdirSync(cloneDir, { recursive: true });
    try {
      execSync(`git clone "${input}" "${cloneDir}"`, { encoding: "utf-8", stdio: "ignore", timeout: 300_000 });
    } catch (e) {
      console.error(`  克隆失败: ${e.stderr || e.message}`);
      process.exit(1);
    }
  }

  return cloneDir;
}

// ─── 入口 ───────────────────────────────────────────────────────────────────

(async () => {
  const isInteractive = !flags.leaderboard && !flags.detail && !flags.battle;
  const lastRepoFile = join(cacheDir, "last-repo");

  // 交互模式且未指定 -r：优先用当前目录（如果是 git 仓库），否则提示输入
  if (isInteractive && !flags.repo) {
    if (isGitRepo(repoPath)) {
      // 当前目录就是 git 仓库，直接用
      console.log(color(`  仓库: ${repoPath}`, C.dim));
    } else {
      // 读取上次使用的路径作为默认值
      let lastRepo = "";
      try { lastRepo = readFileSync(lastRepoFile, "utf-8").trim(); } catch {}
      const hint = lastRepo ? `（回车复用: ${lastRepo}）` : "";

      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((resolve) => rl.question(
        color(`\n  请输入 git 仓库路径或远程 URL ${hint}> `, C.yellow), resolve));
      rl.close();
      const trimmed = answer.trim() || lastRepo;
      if (!trimmed) { console.log(color("  已退出。", C.dim)); process.exit(0); }
      repoPath = resolveRepoPath(trimmed);
      cacheFile = join(cacheDir, `${hashPath(repoPath)}.json`);
    }
  }

  // 校验仓库
  if (!isGitRepo(repoPath)) {
    if (!isInteractive) {
      console.error(`错误: "${repoPath}" 不是一个 git 仓库。请用 -r 指定仓库路径。`);
    } else {
      console.error(color(`错误: "${repoPath}" 不是一个 git 仓库。`, C.red));
    }
    process.exit(1);
  }

  let chars = loadCharacters();

  // 记住本次路径，下次回车直接复用
  if (isInteractive) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(lastRepoFile, repoPath, "utf-8");
  }

  if (flags.battle) {
    quickBattle(chars, flags.battle[0], flags.battle[1] || null);
  } else if (flags.detail) {
    printDetail(chars, flags.detail);
  } else if (flags.leaderboard) {
    printLeaderboard(chars);
  } else {
    while (true) {
      const signal = await interactiveMode(chars);
      if (signal !== "switch") break;
      // 切换仓库：提示输入新路径
      {
        let lastRepo = "";
        try { lastRepo = readFileSync(lastRepoFile, "utf-8").trim(); } catch {}
        const hint = lastRepo ? `（回车复用: ${lastRepo}）` : "";
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = await new Promise((resolve) => rl.question(
          color(`\n  请输入 git 仓库路径或远程 URL ${hint}> `, C.yellow), resolve));
        rl.close();
        const trimmed = answer.trim() || lastRepo;
        if (!trimmed) continue;
        repoPath = resolveRepoPath(trimmed);
        cacheFile = join(cacheDir, `${hashPath(repoPath)}.json`);
        if (!isGitRepo(repoPath)) {
          console.error(color(`错误: "${repoPath}" 不是一个 git 仓库。`, C.red));
          continue;
        }
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(lastRepoFile, repoPath, "utf-8");
        chars = loadCharacters();
      }
    }
  }
})();
