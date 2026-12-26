/** 命令面板的条目与筛选：纯函数，何时构建由 `CommandPalette` 决定（只在打开时）。 */
import type { IconName } from "../components/Icons";
import { allTags, folderPathLabel, type LibraryState } from "../data/library";
import type { AppCommand } from "./appCommands";
import { fuzzyRank } from "./fuzzy";
import type { Heading } from "./outline";

export interface PaletteEntry {
  id: string;
  kind: "note" | "command" | "heading" | "tag";
  title: string;
  sub?: string;
  icon: IconName;
  shortcut?: string;
  keywords?: string;
  /** Filled in by the palette when a query matches. */
  ranges?: [number, number][];
  run(): void;
}

export interface PaletteSource {
  library: LibraryState;
  commands: AppCommand[];
  headings: Heading[];
  onOpenNote(id: string): void;
  onOpenTag(tag: string): void;
  onJumpToHeading(line: number): void;
}

/** 列表最多显示这么多条；只截显示，不截候选。 */
export const PALETTE_LIMIT = 60;

/** 全部条目，顺序就是没输入关键词时的显示顺序，也是同分时的先后。笔记按最近更新排，一篇不落。 */
export function buildPaletteEntries(source: PaletteSource): PaletteEntry[] {
  const { library, commands, headings } = source;

  const commandEntries: PaletteEntry[] = commands
    .filter((command) => !command.enabled || command.enabled())
    .map((command) => ({
      id: `cmd:${command.id}`,
      kind: "command",
      title: command.label,
      sub: command.group,
      icon: command.icon,
      shortcut: command.shortcut,
      keywords: `${command.group} ${command.id}`,
      run: () => command.run(),
    }));

  const headingEntries: PaletteEntry[] = headings.map((heading, index) => ({
    id: `heading:${index}`,
    kind: "heading",
    title: heading.text,
    sub: `本页 · H${heading.level}`,
    icon: "outline",
    run: () => source.onJumpToHeading(heading.line),
  }));

  const noteEntries: PaletteEntry[] = Object.values(library.notes)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((note) => {
      const tags = note.tags.join(" ");
      return {
        id: `note:${note.id}`,
        kind: "note",
        title: note.title,
        sub: [folderPathLabel(note.folderId, library.folders), tags].filter(Boolean).join(" · "),
        icon: "note",
        keywords: `${tags} ${note.id}`,
        run: () => source.onOpenNote(note.id),
      };
    });

  const tagEntries: PaletteEntry[] = allTags(library).map(({ tag, count }) => ({
    id: `tag:${tag}`,
    kind: "tag",
    title: `#${tag}`,
    sub: `${count} 篇笔记`,
    icon: "hash",
    run: () => source.onOpenTag(tag),
  }));

  return [...commandEntries, ...headingEntries, ...noteEntries, ...tagEntries];
}

/** 按输入框内容筛选：`>` 只看命令和本页标题，`#` 只看标签。 */
export function searchPalette(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const raw = query.trim();
  let scoped = entries;
  let text = raw;
  if (raw.startsWith(">")) {
    scoped = entries.filter((entry) => entry.kind === "command" || entry.kind === "heading");
    text = raw.slice(1).trim();
  } else if (raw.startsWith("#")) {
    scoped = entries.filter((entry) => entry.kind === "tag");
    text = raw.slice(1).trim();
  }
  if (!text) return scoped.slice(0, PALETTE_LIMIT);
  return fuzzyRank(
    text,
    scoped,
    (entry) => [
      { text: entry.title, weight: 1 },
      { text: entry.keywords ?? "", weight: 0.5 },
      { text: entry.sub ?? "", weight: 0.35 },
    ],
    PALETTE_LIMIT,
  ).map((ranked) => ({ ...ranked.item, ranges: ranked.ranges }));
}
