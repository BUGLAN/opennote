import { useEffect, useRef, type ReactNode } from "react";
import type { Id, Note } from "../data/types";
import { cn } from "../lib/utils";
import { Icon } from "./Icons";

interface TabBarProps {
  tabs: Id[];
  notes: Record<Id, Note>;
  activeId: Id | null;
  dirty: Record<Id, true>;
  /** 当前活动笔记是否处于只读锁定（`ui.lockedNotes`）。 */
  locked: boolean;
  /**
   * 锁不可切换：画布（只读锁是 md 编辑器概念，按钮置灰）或 HTML 页面（恒为只读，
   * 按钮保持「锁定」的样子但不可点 —— `locked && lockDisabled`）。
   */
  lockDisabled: boolean;
  /** 不可切换时的悬浮说明（为什么不能点）。 */
  lockHint?: string | null;
  onSelect(id: Id): void;
  onClose(id: Id): void;
  /** 切换当前笔记的只读锁定。0.4.0 起新建笔记走命令面板（⌘）与 Ctrl/⌘ + N，这颗位置让给锁。 */
  onToggleLock(): void;
  /**
   * 移动端的「编辑 / 阅读」切换（会话级，不碰只读锁）；null = 不显示（桌面端、锁着的笔记、非 Markdown）。
   * `reading` 为 true 时按钮写「编辑」，否则写「阅读」。
   */
  mobileView?: { reading: boolean; onToggle(): void } | null;
  onPalette(): void;
  onContextMenu(event: React.MouseEvent, id: Id): void;
}

export function TabBar({ tabs, notes, activeId, dirty, locked, lockDisabled, lockHint, onSelect, onClose, onToggleLock, mobileView, onPalette, onContextMenu }: TabBarProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // 当前标签始终露全：标签多或窄屏时，新打开的那个可能在滚动区外。
  useEffect(() => {
    scrollRef.current?.querySelector(".tab.is-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, tabs.length]);

  return (
    <div className="tabbar" role="tablist">
      <div
        className="tabbar__scroll"
        ref={scrollRef}
        onWheel={(event) => {
          // vertical wheel scrolls the strip horizontally — no shift needed
          if (event.deltaY && scrollRef.current) scrollRef.current.scrollLeft += event.deltaY;
        }}
      >
        {tabs.map((id) => {
          const note = notes[id];
          if (!note) return null;
          const active = id === activeId;
          return (
            <div
              key={id}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              className={cn("tab", active && "is-active")}
              title={note.title}
              onClick={() => onSelect(id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect(id);
                }
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  onClose(id);
                }
              }}
              onContextMenu={(event) => onContextMenu(event, id)}
            >
              <span className="tab__label">{note.title}</span>
              {dirty[id] ? <span className="tab__dirty" title="尚未写入本地库" /> : null}
              <button
                type="button"
                className="tab__close"
                title="关闭标签"
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(id);
                }}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          );
        })}
      </div>
      <div className="tabbar__actions">
        {mobileView ? (
          <button
            type="button"
            className="tabbar__mode"
            title={mobileView.reading ? "切换到编辑器" : "切换到阅读视图"}
            onClick={mobileView.onToggle}
          >
            <Icon name={mobileView.reading ? "edit" : "note"} size={14} />
            <span>{mobileView.reading ? "编辑" : "阅读"}</span>
          </button>
        ) : null}
        <button
          type="button"
          className={cn(
            "icon-btn",
            "tabbar__lock",
            locked && "is-locked",
            lockDisabled && (locked ? "tabbar__lock--fixed" : "tabbar__lock--off"),
          )}
          title={lockDisabled ? (lockHint ?? "此标签不受只读锁") : locked ? "只读中 — 点击解锁编辑" : "只读模式（锁定编辑）"}
          aria-pressed={locked}
          disabled={!activeId || lockDisabled}
          onClick={onToggleLock}
        >
          <Icon name={locked ? "lock" : "unlock"} />
        </button>
        <button type="button" className="icon-btn" title="命令面板 (Ctrl/⌘ + K)" onClick={onPalette}>
          <Icon name="command" />
        </button>
      </div>
    </div>
  );
}
