// 课程资料页的搜索分级。页面脚本把每张课程卡的名称交这里评级，再按「哪些该显示」的结果过滤列表。

/**
 * 课程搜索仅匹配课程名，分级：
 *   0 = 名称以关键词开头（前缀连续）
 *   1 = 名称中间连续包含关键词
 *   2 = 按序全字命中（子序列，用于缩写，如「高数」命中「高等数学」）
 *   3 = 部分命中（命中的字 ≥ 2 个且 ≥ 关键词不同字的 2/3），只是兜底
 * 不命中返回 null。
 *
 * @param {string} name    已转成小写的课程名
 * @param {string} keyword 已转成小写、去空格的关键词
 * @returns {0 | 1 | 2 | 3 | null}
 */
export function matchRank(name, keyword) {
  if (!keyword) return 0;
  const at = name.indexOf(keyword);
  if (at === 0) return 0;
  if (at > 0) return 1;
  if (keyword.length >= 2) {
    let ki = 0;
    for (let i = 0; i < name.length && ki < keyword.length; i += 1) {
      if (name[i] === keyword[ki]) ki += 1;
    }
    if (ki === keyword.length) return 2;
    let present = 0;
    const unique = new Set(keyword);
    for (const ch of unique) {
      if (name.includes(ch)) present += 1;
    }
    if (present >= 2 && present * 3 >= unique.size * 2) return 3;
  }
  return null;
}

/**
 * 决定每一项是否因搜索而显示。
 *
 * 0–2 级是“更优结果”，一律显示。3 级（部分命中）只在没有任何更优结果时才兜底显示，且最多 20 条——
 * 例如搜「高等数学」时不再带出「高等代数与解析几何」；只有搜不到任何包含或按序命中的课程时，才给用户一些相近的。
 *
 * @param {Array<0 | 1 | 2 | 3 | null>} ranks     各项的 matchRank 结果（顺序即列表顺序）
 * @param {{ eligible?: (index: number) => boolean }} [options]
 *   eligible(index) 为 false 表示该项已被其它条件排除（例如标签筛选），不参与“有没有更优结果”的判断，也不会显示。
 * @returns {boolean[]} 与 ranks 等长、顺序相同的显示标记
 */
export function searchVisibleFlags(ranks, { eligible } = {}) {
  const isEligible = typeof eligible === "function" ? eligible : () => true;
  const hasStrongMatch = ranks.some((rank, index) => rank !== null && rank < 3 && isEligible(index));
  let partialShown = 0;
  return ranks.map((rank, index) => {
    if (!isEligible(index) || rank === null) return false;
    if (rank < 3) return true;
    return hasStrongMatch ? false : partialShown++ < 20;
  });
}
