/** 菜单离窗口四边至少留这么多；样式里的 `max-height` 按它的两倍扣。 */
export const MENU_MARGIN = 8;

/**
 * 右键菜单的左上角放在哪：从鼠标位置展开，右边、下边放不下就往回收。
 * 比窗口还高时贴住上边，超出的部分由样式的 `max-height` 收住、在菜单里滚。
 *
 * 量 `offsetWidth / offsetHeight`：`getBoundingClientRect` 会算进进场动画那一下的缩放，量出来偏小。
 */
export function placeMenu(menu: HTMLElement, at: { x: number; y: number }): { x: number; y: number } {
  return {
    x: Math.max(MENU_MARGIN, Math.min(at.x, window.innerWidth - menu.offsetWidth - MENU_MARGIN)),
    y: Math.max(MENU_MARGIN, Math.min(at.y, window.innerHeight - menu.offsetHeight - MENU_MARGIN)),
  };
}
