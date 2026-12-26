import { noteKind, type Note } from "../data/types";
import { createStore, type Store } from "../lib/store";
import { countText } from "../lib/utils";

/** 状态栏那一段字数读数。 */
export interface NoteCounts {
  chars: number;
  words: number;
  minutes: number;
}

/** 停笔多久才重算字数。 */
export const NOTE_COUNTS_DELAY = 300;

const NO_COUNTS: NoteCounts = { chars: 0, words: 0, minutes: 0 };

/** 一篇笔记的字数。画布与 HTML 页面不是文章：字数恒为 0，字符数是文件原文长度。 */
export function countNote(note: Pick<Note, "kind" | "content">): NoteCounts {
  if (noteKind(note) !== "note") return { chars: note.content.length, words: 0, minutes: 1 };
  const { chars, words, minutes } = countText(note.content);
  return { chars, words, minutes };
}

export interface NoteCountsTracker {
  store: Store<NoteCounts>;
  /** 状态栏现在显示的是哪篇笔记（每次渲染后调用；没有打开笔记传 `null`）。 */
  show(workspaceId: string | null, note: Note | null): void;
  /** 离开界面：没算完的那一次作废。 */
  dispose(): void;
}

/**
 * 活跃笔记的字数：全文统计要把整篇去标记再逐字数一遍，上万行时一次几毫秒到几十毫秒，
 * 所以不在按键路径上算，停笔 `NOTE_COUNTS_DELAY` 后算一次。
 *
 * 结果**不写回 `Note`**，与 `cursorStore` 同理自成一个 store：写回会换掉 note 对象，
 * 让整棵界面在停笔时再渲染一遍，以 note 为键的缓存也跟着失效，而读字数的只有状态栏。
 *
 * 读数只由「笔记本 + 路径 + 正文」决定：换了笔记（切换、关闭、换笔记本、改名）立即按
 * 新的那篇算，旧定时器同时作废，没算完的字数不可能落到别的笔记上。
 */
export function createNoteCountsTracker(): NoteCountsTracker {
  const store = createStore<NoteCounts>(NO_COUNTS);
  let key: string | null = null;
  let content: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancel = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const publish = (next: NoteCounts): void => {
    const prev = store.get();
    if (prev.chars === next.chars && prev.words === next.words && prev.minutes === next.minutes) return;
    store.set(next);
  };

  return {
    store,
    show(workspaceId, note) {
      const nextKey = note ? `${workspaceId ?? ""}\n${note.id}` : null;
      if (nextKey !== key) {
        cancel();
        key = nextKey;
        content = note?.content ?? null;
        publish(note ? countNote(note) : NO_COUNTS);
        return;
      }
      if (!note || note.content === content) return;
      content = note.content;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        publish(countNote(note));
      }, NOTE_COUNTS_DELAY);
    },
    dispose() {
      cancel();
      key = null;
      content = null;
    },
  };
}
