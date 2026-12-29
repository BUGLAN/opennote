/** 菜单里方向键的落点（WAI-ARIA 的 menu 模式，到头绕回）；`null` = 不是菜单的键。`count` 只数能选的项。 */
export function menuKeyTarget(key: string, index: number, count: number): number | null {
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return index <= 0 ? count - 1 : index - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
