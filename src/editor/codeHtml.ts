import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightCode } from "@lezer/highlight";
import { escapeHtml } from "../lib/utils";
import { codeHighlight } from "./theme";

/** 把一段代码按编辑器同一套语法和配色着色成 HTML；不认识的语言返回 `null`。 */
export async function highlightCodeHtml(code: string, lang: string): Promise<string | null> {
  const description = LanguageDescription.matchLanguageName(languages, lang, false);
  if (!description) return null;
  const { language } = await description.load();
  let html = "";
  highlightCode(
    code,
    language.parser.parse(code),
    codeHighlight,
    (text, classes) => {
      html += classes ? `<span class="${classes}">${escapeHtml(text)}</span>` : escapeHtml(text);
    },
    () => {
      html += "\n";
    },
  );
  return html;
}
