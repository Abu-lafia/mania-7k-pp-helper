import { parseProfile } from "./html.mjs";
import {
  classifyStyle,
  classifyPatterns,
  detailedManiaScore,
  realisticPpAtAcc,
  trackerFullFields,
  quantile,
  diagnosePlayer7k,
} from "./domain.mjs";
import { calculateEntry } from "./calculator.mjs";
import { lowerBoundModePp } from "./global-index.mjs";
import { pool } from "./jobs.mjs";

function parseUserIdentifier(rawQuery) {
  const trimmed = String(rawQuery || "").trim();
  if (!trimmed) throw new Error("Enter an osu! username or user ID.");
  const urlMatch = trimmed.match(/osu\.ppy\.sh\/users\/([^/?#]+)/i);
  const identifier = (urlMatch ? decodeURIComponent(urlMatch[1]) : trimmed).trim();
  if (!identifier || identifier.length > 48 || /[/?#\\]/.test(identifier))
    throw new Error("Enter a valid osu! username or user ID.");
  return identifier;
}

async function osuV2Get(sources, pathAndQuery, { signal, bearerToken, timeout = 14000 } = {}) {
  const url = `https://osu.ppy.sh/api/v2/${pathAndQuery}`;
  if (bearerToken) {
    const response = await sources.fetcher(url, {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "x-api-version": "20220705",
        Accept: "application/json",
        "User-Agent": "mania-7k-pp-helper/1.1 (account analyzer)",
      },
      signal: AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(timeout),
      ]),
    });
    if (!response.ok) {
      const err = new Error(`osu.ppy.sh returned HTTP ${response.status}.`);
      err.status = response.status;
      throw err;
    }
    return response.json();
  }
  return sources.request(url, { signal, timeout, attempts: 2 });
}

function summarizeStyleBucket(scores) {
  if (!scores.length) {
    return {
      count: 0,
      top_avg_pp: 0,
      equiv_total_pp: 0,
      median_acc: null,
      median_stars: null,
      avg_pa_ratio: null,
      avg_good_leak: null,
      avg_miss_rate: null,
    };
  }
  const pps = scores
    .map((s) => s.pp)
    .filter(Number.isFinite)
    .sort((a, b) => b - a);
  const top5 = pps.slice(0, 5);
  const topAvg = top5.length
    ? top5.reduce((a, b) => a + b, 0) / top5.length
    : 0;
  const accs = scores
    .map((s) => s.acc)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const stars = scores
    .map((s) => s.stars ?? s.base_stars)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const pas = scores.map((s) => s.pa_ratio).filter((x) => Number.isFinite(x) && x < 30);
  const leaks = scores.map((s) => s.good_leak_rate).filter(Number.isFinite);
  const misses = scores.map((s) => s.miss_rate).filter(Number.isFinite);
  const mean = (arr) =>
    arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  return {
    count: scores.length,
    top_avg_pp: Math.round(topAvg),
    equiv_total_pp: topAvg > 5 ? Math.round(topAvg * 19.5) : 0,
    median_acc: accs.length ? Number(quantile(accs, 0.5).toFixed(2)) : null,
    median_stars: stars.length ? Number(quantile(stars, 0.5).toFixed(2)) : null,
    avg_pa_ratio: pas.length ? Number(mean(pas).toFixed(2)) : null,
    avg_good_leak: leaks.length ? Number(mean(leaks).toFixed(2)) : null,
    avg_miss_rate: misses.length ? Number(mean(misses).toFixed(2)) : null,
  };
}

function bracketAroundEquivPp(equivPp, fallbackPp = 0, floorMin = 0) {
  const target = equivPp > 200 ? equivPp : fallbackPp;
  if (target < 2200) return [floorMin, 2200];
  const span = Math.max(900, Math.round(target * 0.17));
  const lo = Math.max(floorMin, Math.round((target - span * 0.45) / 100) * 100);
  const hi = Math.min(
    40000,
    Math.max(lo + 900, Math.round((target + span * 0.75) / 100) * 100),
  );
  return [lo, hi];
}

export function synthesizeDeepDiagnosis(profile, tracker, collections, targetKeys = 7) {
  const k = targetKeys === 4 ? 4 : 7;
  const otherK = k === 4 ? 7 : 4;
  const {
    best7k,
    best4kCount,
    totalBestCount,
    pinned7k,
    recent7k,
    recovered7k,
    local7k,
    mostPlayed7k,
  } = collections;

  const uniqueMap = new Map();
  for (const s of [...best7k, ...pinned7k, ...recovered7k, ...local7k, ...recent7k.filter((x) => x.passed)]) {
    if (!(s.is_target ?? s.is7) || s.altered_mod) continue;
    const key = `${s.beatmap_id}:${s.mod}`;
    const prev = uniqueMap.get(key);
    if (!prev || (s.pp ?? 0) > (prev.pp ?? 0) || (!prev.pp && (s.acc ?? 0) > (prev.acc ?? 0))) {
      uniqueMap.set(key, s);
    }
  }
  const activeScores = [...uniqueMap.values()].sort(
    (a, b) => (b.pp ?? 0) - (a.pp ?? 0) || (b.acc ?? 0) - (a.acc ?? 0),
  );

  const riceScores = activeScores.filter((s) => (s.ln_ratio ?? 0) < 0.12);
  const hybridScores = activeScores.filter(
    (s) => (s.ln_ratio ?? 0) >= 0.12 && (s.ln_ratio ?? 0) < 0.4,
  );
  const lnScores = activeScores.filter((s) => (s.ln_ratio ?? 0) >= 0.4);

  const styleBreakdown = {
    rice: summarizeStyleBucket(riceScores),
    hybrid: summarizeStyleBucket(hybridScores),
    ln: summarizeStyleBucket(lnScores),
  };

  const clientBreakdown = {
    stable: activeScores.filter((s) => s.client === "stable").length,
    lazer_cl: activeScores.filter((s) => s.client === "lazer_cl").length,
    lazer_v2: activeScores.filter((s) => s.client === "lazer_v2").length,
  };

  const modeTracker = k === 4 ? tracker.mode_4k : tracker.mode_7k;
  const otherTracker = k === 4 ? tracker.mode_7k : tracker.mode_4k;
  const rcSkills = modeTracker?.regular?.skillsets || {};
  const lnSkills = modeTracker?.ln?.skillsets || {};
  const skillItems = (
    k === 4
      ? [
          { id: "tech", label: "技巧 / 切分 (Tech)", pattern: "rice", dan: rcSkills.tech },
          { id: "stamina", label: "耐力 / 乱打 (Stamina)", pattern: "stream", dan: rcSkills.stamina || rcSkills.stream },
          { id: "jack", label: "纵连爆发 (Jack)", pattern: "jack", dan: rcSkills.jack },
          { id: "lntechnical", label: "面条技巧 (LN Tech)", pattern: "ln", dan: lnSkills.lntechnical || lnSkills.lngeneral },
          { id: "lnspeed", label: "高速面条 (LN Speed)", pattern: "short_ln", dan: lnSkills.lnspeed || lnSkills.lnrelease },
          { id: "lnhybrid", label: "混合/盾面 (LN Hybrid/Walls)", pattern: "long_ln", dan: lnSkills.lnhybrid || lnSkills.lnwalls },
        ]
      : [
          { id: "stream", label: "乱打 / 楼梯 (Stream)", pattern: "stream", dan: rcSkills.stream },
          { id: "tech", label: "技巧 / 切分 (Tech)", pattern: "rice", dan: rcSkills.tech },
          { id: "speed", label: "高密 / 速度 (Speed)", pattern: "stream", dan: rcSkills.speed },
          { id: "jack", label: "纵连爆发 (Jack)", pattern: "jack", dan: rcSkills.jack },
          { id: "lngeneral", label: "常规面条 (LN General)", pattern: "ln", dan: lnSkills.lngeneral || lnSkills.lnhybrid },
          { id: "lnrelease", label: "面尾释放 (LN Release)", pattern: "short_ln", dan: lnSkills.lnrelease || lnSkills.lntechnical },
        ]
  ).filter((x) => x.dan);

  const sortedSkills = [...skillItems].sort(
    (a, b) => a.dan.rating - b.dan.rating,
  );
  const weakestSkill = sortedSkills[0] || null;
  const strongestSkill = sortedSkills.at(-1) || null;

  const findings = [];
  const mainPp = Number(profile.pp) || 0;
  const otherPp = Number(k === 4 ? profile.pp_7k : profile.pp_4k) || 0;
  const mainRegular = modeTracker?.regular || profile.regular;
  const mainLn = modeTracker?.ln || profile.ln;

  if (otherPp > mainPp + 1500) {
    const orc = otherTracker?.regular?.label;
    const oln = otherTracker?.ln?.label;
    findings.push({
      tone: "info",
      title: `跨键位底力溢出（${otherK}K / BMS 迁移特征）`,
      detail: `你的 ${otherK}K 达到 ${Math.round(otherPp)} pp${orc ? `（常规 ${orc}${oln ? ` / LN ${oln}` : ""}）` : ""}，而 ${k}K 为 ${Math.round(mainPp)} pp。你的单指爆发与读谱上限高于当前 ${k}K 分段，总 Mania BP 前 ${totalBestCount} 中有 ${best4kCount} 首为 ${otherK}K${recovered7k.length ? `（已通过 most_played + 分支定界为你穿透追回 ${recovered7k.length} 首被挤出榜单的 ${k}K 成绩）` : ""}。`,
    });
  } else if (recovered7k.length > 0) {
    findings.push({
      tone: "info",
      title: `双修隐藏成绩穿透追回（+${recovered7k.length} 首 ${k}K 代表作）`,
      detail: `由于你的总 Mania BP 前 200 被另一键位占据了 ${best4kCount} 个名额，系统已通过全历史游玩记录与 ${k}K 谱面字典为你完整追回 ${recovered7k.length} 首隐藏 ${k}K 成绩。`,
    });
  }

  const riceEq =
    styleBreakdown.rice.equiv_total_pp ||
    styleBreakdown.hybrid.equiv_total_pp ||
    Math.round(mainPp);
  const lnDanEquiv = mainLn?.rating
    ? Math.round(mainLn.rating * (k === 4 ? 820 : 760) + 1300)
    : 0;
  const lnEq = styleBreakdown.ln.equiv_total_pp || lnDanEquiv;

  if (
    (styleBreakdown.rice.count >= 2 && styleBreakdown.ln.count === 0) ||
    riceEq - lnEq >= 1100 ||
    ((mainRegular?.rating || 0) - (mainLn?.rating || 0) >= 1.1)
  ) {
    findings.push({
      tone: "bottleneck",
      title: "显著的「纯米强、LN 弱」偏科断层",
      detail: `${k}K 纯米/少面战力约合 ${riceEq || "--"} pp${mainRegular ? `（常规段位 ${mainRegular.label}）` : ""}，但 LN 战力仅约合 ${lnEq || "起步阶段"} pp${mainLn ? `（LN 段位 ${mainLn.label}，仅 ${styleBreakdown.ln.count} 首纯 LN 代表作）` : ""}。建议通过下方「少面过渡阶梯」与「LN 专项补课阶梯」按 0.25★ 递增补齐。`,
    });
  } else if (lnEq - riceEq >= 1100) {
    findings.push({
      tone: "bottleneck",
      title: "「LN 强、纯米弱」偏科特征",
      detail: `你的 ${k}K 面条控准约合 ${lnEq} pp，高于纯米发力（约 ${riceEq} pp）。建议搭配「纯米主修阶梯」补强高速单发乱打与纵连发力。`,
    });
  }

  if (
    styleBreakdown.rice.avg_pa_ratio != null &&
    (styleBreakdown.ln.avg_good_leak != null || styleBreakdown.hybrid.avg_good_leak != null)
  ) {
    const ricePa = styleBreakdown.rice.avg_pa_ratio;
    const lnLeak =
      styleBreakdown.ln.avg_good_leak ?? styleBreakdown.hybrid.avg_good_leak;
    const riceLeak = styleBreakdown.rice.avg_good_leak ?? 0;
    if (lnLeak > riceLeak + 1.2 || lnLeak >= 3.2) {
      findings.push({
        tone: "bottleneck",
        title: "面尾释放掉准泄漏（200 / 100 偏高）",
        detail: `纯米谱平均彩黄比达 ${ricePa}:1（黄以下掉准仅 ${riceLeak}%），但在含面谱面中 200/100/50 占比升至 ${lnLeak}%。说明按住长条时多指独立松手时机偏紧或过早抬指，建议先刷「短面 (<240ms) / 少面 (<25% LN)」建立松手节奏感。`,
      });
    } else if (ricePa >= 1.8) {
      findings.push({
        tone: "strength",
        title: `高彩黄准度优势（彩黄比 ${ricePa}:1）`,
        detail: `你的 320:300 彩黄比达到 ${ricePa}:1，在 osu!mania PP 算法的高准度陡峭区间（96.5%→99%）吃分效率极高，同星级谱面比同分段玩家多拿 8%~15% 单曲 pp。`,
      });
    }
  }

  if (strongestSkill && weakestSkill && strongestSkill.id !== weakestSkill.id) {
    findings.push({
      tone: "tip",
      title: `子技术栈极差：最强「${strongestSkill.label.split(" ")[0]} ${strongestSkill.dan.label}」 vs 最弱「${weakestSkill.label.split(" ")[0]} ${weakestSkill.dan.label}」`,
      detail: `Mania Tracker ${k}K 细分显示你的 ${strongestSkill.label} 达到 ${strongestSkill.dan.rating.toFixed(2)}，而 ${weakestSkill.label} 为 ${weakestSkill.dan.rating.toFixed(2)}（相差 ${(strongestSkill.dan.rating - weakestSkill.dan.rating).toFixed(2)} 段），补齐该短板能最快解锁下一整段位。`,
    });
  }

  if (clientBreakdown.stable + clientBreakdown.lazer_cl > 0 && (styleBreakdown.ln.count + styleBreakdown.hybrid.count) > 0) {
    findings.push({
      tone: "info",
      title: "客户端面尾判定差异提示（Stable / CL vs Lazer）",
      detail: `检测到你有 ${clientBreakdown.stable + clientBreakdown.lazer_cl} 首 ${k}K 代表作在 Stable 或 Lazer+CL 下完成（面尾严格限制且断尾易连带掉准），${clientBreakdown.lazer_v2} 首在 Lazer 原生规则下完成。练习 ${k}K LN 时若在 Stable 感觉尾判卡手，属正常机制差异。`,
    });
  }

  if (!findings.length) {
    findings.push({
      tone: "strength",
      title: `均衡发展型 ${k}K 档案`,
      detail: `已扫描 ${activeScores.length} 首有效 ${k}K 成绩，纯米与 LN 发展较为均衡，可直接按当前分段阶梯向上推进 0.25★。`,
    });
  }

  // Re-farm targets: existing 7K maps (excluding <93.2% mash runs) with realistic +1.2%~1.5% Acc potential gain
  const refarmTargets = activeScores
    .filter(
      (s) =>
        Number.isFinite(s.pp_max) &&
        Number.isFinite(s.acc) &&
        s.acc >= 93.2 &&
        s.acc < 98.4 &&
        ["ranked", "approved"].includes(String(s.status).toLowerCase()),
    )
    .map((s) => {
      const step = s.acc < 95.5 ? 1.5 : 1.2;
      const targetAcc = Number(Math.min(98.8, s.acc + step).toFixed(1));
      const targetPp = realisticPpAtAcc(s.pp_max, targetAcc);
      const currentPp =
        Number.isFinite(s.pp) && s.pp > 0
          ? s.pp
          : realisticPpAtAcc(s.pp_max, s.acc) || 0;
      const gain = Math.round((targetPp || 0) - currentPp);
      return {
        beatmap_id: s.beatmap_id,
        beatmapset_id: s.beatmapset_id,
        title: s.title,
        artist: s.artist,
        difficulty: s.difficulty,
        mod: s.mod,
        stars: s.stars,
        ln_ratio: s.ln_ratio,
        style: s.style,
        current_acc: Number(s.acc.toFixed(2)),
        current_pp: Math.round(currentPp),
        target_acc: targetAcc,
        target_pp: Math.round(targetPp || 0),
        gain_pp: gain,
        miss_count: s.judgements?.miss ?? null,
        good_leak_rate: s.good_leak_rate,
        osu_url: s.osu_url,
        download_sayo: s.download_sayo,
      };
    })
    .filter((x) => x.gain_pp >= 10)
    .sort((a, b) => b.gain_pp - a.gain_pp)
    .slice(0, 8);

  // Build 4 tailored Lookup Table Prescriptions
  const riceBracket = bracketAroundEquivPp(
    Math.round(riceEq * 1.05),
    Math.max(mainPp, 1500),
  );
  const bridgeCenter =
    lnEq > 0 ? Math.round(lnEq * 0.65 + riceEq * 0.35) : Math.round(Math.max(1600, riceEq * 0.62));
  const bridgeBracket = bracketAroundEquivPp(bridgeCenter, 2200);
  const lnBracket = bracketAroundEquivPp(
    lnEq > 0 ? Math.round(lnEq * 1.04) : 1600,
    1800,
  );
  const weakEquivLinear = weakestSkill
    ? Math.round(weakestSkill.dan.rating * (k === 4 ? 820 : 780) + 1400)
    : 0;
  const weakCenter = weakestSkill
    ? weakestSkill.dan.rating >= 10 && mainPp > weakEquivLinear
      ? Math.round(mainPp * 0.88)
      : weakEquivLinear
    : 0;
  const weakBracket = weakestSkill
    ? bracketAroundEquivPp(weakCenter, mainPp)
    : riceBracket;

  const prescriptions = [
    {
      id: "rice_push",
      title: "纯米主修冲分阶梯",
      badge: `${riceBracket[0]} - ${riceBracket[1]} pp · 纯米`,
      description: `匹配你真实的纯米单曲上限，按 0.25★ 梯度筛出高共识吃分米图，直接扩充 ${k}K 主力 BP。`,
      mode: "pp",
      min: riceBracket[0],
      max: riceBracket[1],
      filters: {
        style: "rice",
        speed: "all",
        pattern: "all",
        hideOutliers: true,
        hidePlayed: false,
      },
    },
    {
      id: "hybrid_bridge",
      title: "少面/短面无痛过渡表",
      badge: `${bridgeBracket[0]} - ${bridgeBracket[1]} pp · 10%-25% LN`,
      description:
        k === 7
          ? "专为 BMS / 4K 纯米转 7K 玩家设计：仅保留少量短按面条的混合谱，在不卡手的前提下建立多指按压与松手协调。"
          : "专为纯米转 4K 混合/面条玩家设计：仅保留少量短按面条的过渡谱，在不卡手的前提下建立长短混押与松手协调。",
      mode: "pp",
      min: bridgeBracket[0],
      max: bridgeBracket[1],
      filters: {
        style: "light_ln",
        speed: "all",
        pattern: "all",
        hideOutliers: true,
        hidePlayed: false,
      },
    },
    {
      id: "ln_rehab",
      title: "LN 零断层补课阶梯",
      badge: `${lnBracket[0]} - ${lnBracket[1]} pp · 面条 ≥40%`,
      description:
        "对齐你实际的 LN 段位与尾判控制力，从低星级常规面条逐档爬升，彻底告别越级糊面条。",
      mode: "pp",
      min: lnBracket[0],
      max: lnBracket[1],
      filters: {
        style: "ln",
        speed: "all",
        pattern: "all",
        hideOutliers: true,
        hidePlayed: false,
      },
    },
    {
      id: "weak_skill",
      title: weakestSkill
        ? `短板特训：${weakestSkill.label.split(" ")[0]}`
        : "高密乱打与和弦进阶",
      badge: `${weakBracket[0]} - ${weakBracket[1]} pp · 键型专项`,
      description: weakestSkill
        ? `针对 Mania Tracker 检测出的最弱子项（${weakestSkill.label} ${weakestSkill.dan.label}）定向筛选对应键型谱面。`
        : `定向筛选高共识乱打与和弦谱面，提升 ${k} 轨横向识谱与切分密度。`,
      mode: "pp",
      min: weakBracket[0],
      max: weakBracket[1],
      filters: {
        style: "all",
        speed: "all",
        pattern: weakestSkill?.pattern && weakestSkill.pattern !== "rice" && weakestSkill.pattern !== "ln"
          ? weakestSkill.pattern
          : "stream",
        hideOutliers: true,
        hidePlayed: false,
      },
    },
  ];

  const recentPassed = recent7k.filter((s) => s.passed).length;
  const recentFailed = recent7k.length - recentPassed;

  return {
    legacy_compat: diagnosePlayer7k(profile, activeScores),
    counts: {
      total_mania_bps_checked: totalBestCount,
      mania_4k_bps: best4kCount,
      mania_7k_bps: best7k.length,
      mania_other_bps: best4kCount,
      mania_target_bps: best7k.length,
      recovered_7k_scores: recovered7k.length,
      recovered_target_scores: recovered7k.length,
      pinned_7k_scores: pinned7k.length,
      recent_7k_plays: recent7k.length,
      recent_7k_passed: recentPassed,
      recent_7k_failed: recentFailed,
      local_replays_analyzed: local7k.length,
      unique_7k_analyzed: activeScores.length,
      unique_target_analyzed: activeScores.length,
      most_played_7k_maps: mostPlayed7k.length,
      most_played_target_maps: mostPlayed7k.length,
    },
    style_breakdown: styleBreakdown,
    client_breakdown: clientBreakdown,
    skill_items: skillItems,
    weakest_skill: weakestSkill,
    strongest_skill: strongestSkill,
    findings,
    refarm_targets: refarmTargets,
    prescriptions,
    all_active_scores: activeScores,
    active_scores: activeScores.slice(0, 100),
    recent_scores: recent7k.slice(0, 25),
    most_played_7k: mostPlayed7k.slice(0, 25),
  };
}

export async function analyzePlayerAccount(
  sources,
  { user, keys = 7, refresh = false, bearerToken = "", localReplays = [] } = {},
  signal,
) {
  const k = Number(keys) === 4 ? 4 : 7;
  const cleanToken = String(bearerToken || "").trim();
  const hasLocalReplays = Array.isArray(localReplays) && localReplays.length > 0;
  const identifier = user ? parseUserIdentifier(user) : null;
  if (!identifier && !hasLocalReplays)
    throw new Error("Enter an osu! username or user ID.");

  const cacheKey =
    !cleanToken && !hasLocalReplays && identifier
      ? `account-deep-v3:${k}k:${identifier.toLowerCase()}`
      : null;
  if (cacheKey && !refresh) {
    const cached = sources.cache.get?.(cacheKey, 600000);
    if (cached) {
      sources.hits++;
      return cached;
    }
  }

  const canUseApi = !!(cleanToken || sources.auth);

  // 1. Resolve User Profile (7K + 4K variants, grades, play time, rank history)
  let profile = {
    id: 0,
    username: identifier || "Local Replay Player",
    country: "",
    pp: 0,
    pp_4k: 0,
    overall_mania_pp: 0,
    profile_rank: null,
    rank_4k: null,
    country_rank_7k: null,
    accuracy: null,
    play_count: 0,
    play_time_hours: 0,
    avatar: "",
    rank_history: [],
    monthly_playcounts: [],
  };

  if (identifier) {
    let loaded = false;
    if (canUseApi) {
      try {
        const keyType = /^\d+$/.test(identifier) ? "id" : "username";
        const u = await osuV2Get(
          sources,
          `users/${encodeURIComponent(identifier)}/mania?key=${keyType}`,
          { signal, bearerToken: cleanToken },
        );
        if (u?.id) {
          const v7 = u.statistics?.variants?.find((v) => v.variant === "7k");
          const v4 = u.statistics?.variants?.find((v) => v.variant === "4k");
          const vMain = k === 4 ? v4 : v7;
          profile = {
            id: Number(u.id),
            key_count: k,
            username: u.username,
            country: u.country_code || "",
            country_name: u.country?.name || "",
            avatar: u.avatar_url || `https://a.ppy.sh/${u.id}`,
            pp: Number.isFinite(vMain?.pp) ? vMain.pp : 0,
            profile_rank: vMain?.global_rank ?? null,
            country_rank_7k: v7?.country_rank ?? null,
            country_rank_4k: v4?.country_rank ?? null,
            pp_7k: Number.isFinite(v7?.pp) ? v7.pp : 0,
            rank_7k: v7?.global_rank ?? null,
            pp_4k: Number.isFinite(v4?.pp) ? v4.pp : 0,
            rank_4k: v4?.global_rank ?? null,
            overall_mania_pp: Number.isFinite(u.statistics?.pp)
              ? u.statistics.pp
              : 0,
            overall_rank: u.statistics?.global_rank ?? null,
            accuracy: Number.isFinite(u.statistics?.hit_accuracy)
              ? Number(u.statistics.hit_accuracy.toFixed(2))
              : null,
            play_count: u.statistics?.play_count || 0,
            play_time_hours: u.statistics?.play_time
              ? Number((u.statistics.play_time / 3600).toFixed(1))
              : 0,
            max_combo: u.statistics?.maximum_combo || 0,
            grades: {
              ss:
                (u.statistics?.grade_counts?.ss || 0) +
                (u.statistics?.grade_counts?.ssh || 0),
              s:
                (u.statistics?.grade_counts?.s || 0) +
                (u.statistics?.grade_counts?.sh || 0),
              a: u.statistics?.grade_counts?.a || 0,
            },
            rank_history: Array.isArray(u.rank_history?.data)
              ? u.rank_history.data.slice(-90)
              : [],
            monthly_playcounts: Array.isArray(u.monthly_playcounts)
              ? u.monthly_playcounts.slice(-12)
              : [],
          };
          loaded = true;
        }
      } catch (err) {
        signal?.throwIfAborted();
        if (err?.status === 404) throw new Error("osu! player not found.");
        if (cleanToken && err?.status === 401)
          throw new Error("The provided osu! API v2 Bearer token is invalid or expired.");
      }
    }
    if (!loaded) {
      const html = await sources.request(
        `https://osu.ppy.sh/users/${encodeURIComponent(identifier)}/mania`,
        { signal, type: "text", timeout: 15000, attempts: 2 },
      );
      const parsed = parseProfile(html, null, { allowZero7k: true, keys: k });
      profile = { ...profile, ...parsed, key_count: k };
    }
  }

  // 2. Parallel Multi-Endpoint Account Fetch (BP Top 200, Pinned, Recent incl. fails, Most Played, Mania Tracker)
  const fetchBest200 = async () => {
    if (!profile.id) return [];
    if (canUseApi) {
      const p1 = await osuV2Get(
        sources,
        `users/${profile.id}/scores/best?mode=mania&limit=100&legacy_only=0&offset=0`,
        { signal, bearerToken: cleanToken },
      ).catch(() => []);
      if (!Array.isArray(p1)) return [];
      if (p1.length < 100) return p1;
      const p2 = await osuV2Get(
        sources,
        `users/${profile.id}/scores/best?mode=mania&limit=100&legacy_only=0&offset=100`,
        { signal, bearerToken: cleanToken },
      ).catch(() => []);
      return [...p1, ...(Array.isArray(p2) ? p2 : [])];
    }
    const webScores = await sources
      .request(
        `https://osu.ppy.sh/users/${profile.id}/scores/best?mode=mania&limit=50&legacy_only=0&offset=0`,
        { signal },
      )
      .catch(() => []);
    return Array.isArray(webScores) ? webScores : [];
  };

  const fetchPinned = async () => {
    if (!profile.id || !canUseApi) return [];
    const rows = await osuV2Get(
      sources,
      `users/${profile.id}/scores/pinned?mode=mania&limit=50&legacy_only=0`,
      { signal, bearerToken: cleanToken },
    ).catch(() => []);
    return Array.isArray(rows) ? rows : [];
  };

  const fetchRecent = async () => {
    if (!profile.id || !canUseApi) return [];
    const rows = await osuV2Get(
      sources,
      `users/${profile.id}/scores/recent?mode=mania&include_fails=1&limit=50&legacy_only=0`,
      { signal, bearerToken: cleanToken },
    ).catch(() => []);
    return Array.isArray(rows) ? rows : [];
  };

  const fetchMostPlayed = async () => {
    if (!profile.id || !canUseApi) return [];
    const rows = await osuV2Get(
      sources,
      `users/${profile.id}/beatmapsets/most_played?limit=100&offset=0`,
      { signal, bearerToken: cleanToken },
    ).catch(() => []);
    return Array.isArray(rows) ? rows : [];
  };

  const fetchFullTracker = async () => {
    if (!profile.id) return trackerFullFields(null);
    const raw = await sources
      .cached(
        `tracker-raw-v1:${profile.id}`,
        refresh ? 0 : 3600000,
        () =>
          sources.request(
            `https://api.mania-tracker.com/api/profiles/${profile.id}/skills`,
            { signal, timeout: 10000, attempts: 2 },
          ),
      )
      .catch(() => null);
    return trackerFullFields(raw);
  };

  const [rawBest, rawPinned, rawRecent, rawMostPlayed, tracker] =
    await Promise.all([
      fetchBest200(),
      fetchPinned(),
      fetchRecent(),
      fetchMostPlayed(),
      fetchFullTracker(),
    ]);

  const parsedBest = rawBest
    .map((s, idx) => detailedManiaScore(s, "best", idx, k))
    .filter(Boolean);
  const best7k = parsedBest.filter((s) => s.is_target && !s.altered_mod);
  const otherK = k === 4 ? 7 : 4;
  const best4kCount = parsedBest.filter((s) => s.key_count === otherK).length;

  const pinned7k = rawPinned
    .map((s) => detailedManiaScore(s, "pinned", null, k))
    .filter((s) => s?.is_target && !s.altered_mod);

  const recent7k = rawRecent
    .map((s) => detailedManiaScore(s, "recent", null, k))
    .filter((s) => s?.is_target && !s.altered_mod);

  // 3. Full Dual-Key Recovery & Most-Played Discovery (works symmetrically for 7K and 4K!)
  let mostPlayed7k = [];
  const recovered7k = [];
  if (canUseApi && profile.id) {
    const targetModePp = Number(profile.pp) || 0;
    const isTruncated =
      targetModePp > 5 &&
      parsedBest.length >= 200 &&
      best7k.length < 50 &&
      targetModePp - lowerBoundModePp(best7k) > 2.0;
    if (isTruncated && sources.globalIndex) {
      const rec = await sources.globalIndex.recoverDualKeyScores(
        profile.id,
        k,
        best7k,
        {
          signal,
          maxMostPlayedPages: 16,
          maxCandidateChecks: 28,
          candidateConcurrency: 4,
          requester: (pathAndQuery) =>
            osuV2Get(sources, pathAndQuery, { signal, bearerToken: cleanToken }),
        },
      );
      recovered7k.push(...rec.recovered);
    }

    if (rawMostPlayed.length) {
      const otherKeyRegex =
        k === 4 ? /\b(?:[1-35-9]|10)k\b/i : /\b(?:[1-689]|10)k\b/i;
      const myKeyRegex = k === 4 ? /\b4k\b/i : /\b7k\b/i;
      const candidateItems = rawMostPlayed
        .filter((item) => {
          if (item?.beatmap?.mode !== "mania") return false;
          const ver = String(item.beatmap.version || "");
          if (otherKeyRegex.test(ver) && !myKeyRegex.test(ver)) return false;
          return true;
        })
        .slice(0, 50);

      if (candidateItems.length) {
        const query = new URLSearchParams();
        for (const item of candidateItems)
          query.append("ids[]", String(item.beatmap_id));
        const fullBeatmaps = await osuV2Get(sources, `beatmaps?${query}`, {
          signal,
          bearerToken: cleanToken,
        }).catch(() => ({ beatmaps: [] }));
        const byId = new Map(
          (fullBeatmaps?.beatmaps || []).map((b) => [Number(b.id), b]),
        );

        for (const item of candidateItems) {
          const b = byId.get(Number(item.beatmap_id));
          if (!b || b.mode_int !== 3 || b.convert || Math.round(b.cs) !== k)
            continue;
          const circles = Number(b.count_circles) || 0;
          const sliders = Number(b.count_sliders) || 0;
          const total = circles + sliders;
          const lnRatio = total > 0 ? sliders / total : null;
          mostPlayed7k.push({
            beatmap_id: b.id,
            beatmapset_id: b.beatmapset_id,
            play_count: item.count || 0,
            title: item.beatmapset?.title || b.beatmapset?.title || "",
            artist: item.beatmapset?.artist || b.beatmapset?.artist || "",
            creator: item.beatmapset?.creator || b.beatmapset?.creator || "",
            difficulty: b.version,
            status: b.status || item.beatmapset?.status || "unknown",
            stars: Number(b.difficulty_rating) || null,
            ln_ratio: lnRatio,
            style: classifyStyle(lnRatio),
            beatmap_full: b,
            beatmapset_full: item.beatmapset || b.beatmapset,
            osu_url: `https://osu.ppy.sh/beatmapsets/${b.beatmapset_id}#mania/${b.id}`,
            download_sayo: `https://dl.sayobot.cn/beatmaps/download/novideo/${b.beatmapset_id}`,
          });
        }

        if (!sources.globalIndex) {
          const knownBestIds = new Set(best7k.map((s) => s.beatmap_id));
          const toRecover = mostPlayed7k
            .filter(
              (m) =>
                !knownBestIds.has(m.beatmap_id) &&
                ["ranked", "approved", "loved"].includes(
                  String(m.status).toLowerCase(),
                ),
            )
            .slice(0, 12);

          await pool(
            toRecover,
            3,
            async (m) => {
              const res = await osuV2Get(
                sources,
                `beatmaps/${m.beatmap_id}/scores/users/${profile.id}/all?ruleset=mania`,
                { signal, bearerToken: cleanToken },
              ).catch(() => null);
              const list = Array.isArray(res?.scores) ? res.scores : [];
              const bestByMod = new Map();
              for (const rawScore of list) {
                const hydrated = detailedManiaScore(
                  {
                    ...rawScore,
                    beatmap: m.beatmap_full,
                    beatmapset: m.beatmapset_full,
                  },
                  "recovered",
                  null,
                  k,
                );
                if (!hydrated?.is_target || hydrated.altered_mod) continue;
                const prev = bestByMod.get(hydrated.mod);
                if (!prev || (hydrated.pp ?? -1) > (prev.pp ?? -1)) {
                  bestByMod.set(hydrated.mod, hydrated);
                }
              }
              recovered7k.push(...bestByMod.values());
            },
            signal,
          );
        }
      }
    }
  }

  // 4. Optional Local .osr Replay Headers Lookup & Hydration
  const local7k = [];
  if (canUseApi && hasLocalReplays) {
    const validReplays = localReplays
      .filter((r) => typeof r?.checksum === "string" && /^[a-f0-9]{32}$/i.test(r.checksum))
      .slice(0, 25);
    await pool(
      validReplays,
      4,
      async (rep, idx) => {
        const b = await osuV2Get(
          sources,
          `beatmaps/lookup?checksum=${rep.checksum.toLowerCase()}`,
          { signal, bearerToken: cleanToken },
        ).catch(() => null);
        if (!b || b.mode_int !== 3 || b.convert || Math.round(b.cs) !== k)
          return;
        const hydrated = detailedManiaScore(
          {
            id: `local:${rep.checksum}:${rep.timestamp || idx}`,
            mods: Number(rep.mods) || 0,
            total_score: Number(rep.total_score) || 0,
            max_combo: Number(rep.max_combo) || 0,
            passed: true,
            build_id: rep.is_lazer ? 1 : null,
            legacy_score_id: rep.is_lazer ? null : 1,
            created_at: rep.timestamp || null,
            statistics: {
              perfect: Number(rep.count_geki) || 0,
              great: Number(rep.count_300) || 0,
              good: Number(rep.count_katu) || 0,
              ok: Number(rep.count_100) || 0,
              meh: Number(rep.count_50) || 0,
              miss: Number(rep.count_miss) || 0,
            },
            beatmap: b,
            beatmapset: b.beatmapset || {
              id: b.beatmapset_id,
              artist: "Unknown",
              title: `Beatmap #${b.id}`,
              creator: "",
              status: b.status,
            },
          },
          "local_osr",
          null,
          k,
        );
        if (hydrated?.is_target && !hydrated.altered_mod) local7k.push(hydrated);
      },
      signal,
    );
  }

  // 5. Run WASM rosu-pp-js + .osu HitObject Pattern Forensics on unique target-key scores
  const all7kScores = [
    ...best7k,
    ...pinned7k,
    ...recovered7k,
    ...local7k,
    ...recent7k,
  ];
  const calcMap = new Map();
  for (const s of all7kScores) {
    const mapKey = `${s.beatmap_id}:${s.mod}`;
    if (!calcMap.has(mapKey) && calcMap.size < 45) calcMap.set(mapKey, s);
  }
  const calcResults = new Map();
  const uncachedEntries = [];
  for (const [mapKey, sample] of calcMap.entries()) {
    const cat = sources.globalIndex?.catalog?.get(Number(sample.beatmap_id));
    if (cat && cat.key_count === k) {
      if (!cat.calc && cat.calc_json) {
        try {
          cat.calc = JSON.parse(cat.calc_json);
        } catch {}
      }
      const pre = cat.calc?.[sample.mod];
      if (pre) {
        calcResults.set(mapKey, pre);
        continue;
      }
    }
    uncachedEntries.push([mapKey, sample]);
  }
  if (uncachedEntries.length) {
    await pool(
      uncachedEntries,
      8,
      async ([mapKey, sample]) => {
        try {
          const mapDeadline = AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(6000),
          ]);
          const res = await calculateEntry(sample, sources, mapDeadline, k);
          calcResults.set(mapKey, res);
        } catch {}
      },
      signal,
    );
  }

  for (const s of all7kScores) {
    const calc = calcResults.get(`${s.beatmap_id}:${s.mod}`);
    if (calc) {
      Object.assign(s, calc);
    } else {
      if (s.stars == null && Number.isFinite(s.base_stars) && s.mod === "NM")
        s.stars = s.base_stars;
      s.patterns = classifyPatterns(s);
    }
    if ((s.pp == null || s.pp === 0) && Number.isFinite(s.pp_max) && Number.isFinite(s.acc) && s.passed) {
      s.estimated_pp = Number(realisticPpAtAcc(s.pp_max, s.acc).toFixed(1));
    }
  }

  const modeTrackerOut = k === 4 ? tracker.mode_4k : tracker.mode_7k;
  const modeRegular = modeTrackerOut?.regular || (k === 7 ? tracker.regular : null);
  const modeLn = modeTrackerOut?.ln || (k === 7 ? tracker.ln : null);
  const profileForDiag = { ...profile, regular: modeRegular, ln: modeLn };

  const deep = synthesizeDeepDiagnosis(
    profileForDiag,
    tracker,
    {
      best7k,
      best4kCount,
      totalBestCount: parsedBest.length,
      pinned7k,
      recent7k,
      recovered7k,
      local7k,
      mostPlayed7k,
    },
    k,
  );

  const played7k = (deep.all_active_scores || deep.active_scores).map((s) => ({
    beatmap_id: s.beatmap_id,
    mod: s.mod,
    pp: s.pp ?? s.estimated_pp ?? null,
    acc: s.acc,
    ln_ratio: s.ln_ratio,
  }));
  delete deep.all_active_scores;

  const payload = {
    analyzed_at: new Date().toISOString(),
    api_powered: canUseApi,
    key_count: k,
    ...profile,
    regular: modeRegular,
    ln: modeLn,
    tracker_updated_at: tracker.tracker_updated_at,
    tracker_status: tracker.tracker_status,
    tracker_7k: tracker.mode_7k,
    tracker_4k: tracker.mode_4k,
    diagnosis: deep.legacy_compat,
    deep,
    played_7k: played7k,
  };

  if (cacheKey) sources.cache.set?.(cacheKey, payload);
  return payload;
}
