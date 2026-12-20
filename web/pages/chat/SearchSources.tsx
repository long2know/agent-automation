import { Body1Strong, Caption1, makeStyles, tokens } from "@fluentui/react-components";
import { z } from "zod";
import { type ExecutionStep, type WebSearchResult, webSearch } from "../../../shared/index.js";
import { useUiStyles } from "../../ui";
import { searchLabels, searchProvider } from "./search";
import { WebLink, webUrl } from "./WebLink";

const result = z.object({
  provider: webSearch.exclude(["off"]),
  query: z.string(),
  results: z.array(z.object({ title: z.string(), url: z.string(), snippet: z.string() })),
}) satisfies z.ZodType<WebSearchResult>;

const useStyles = makeStyles({
  sources: {
    margin: 0,
    maxHeight: "15rem",
    overflowY: "auto",
    paddingInlineStart: tokens.spacingHorizontalXXL,
    "& li": { marginBlockStart: tokens.spacingVerticalXS },
  },
  snippet: {
    color: tokens.colorNeutralForeground2,
    display: "-webkit-box",
    WebkitBoxOrient: "vertical",
    WebkitLineClamp: 2,
    overflow: "hidden",
  },
});

export function SearchSources({ tool }: { tool: ExecutionStep }) {
  const ui = useUiStyles();
  const styles = useStyles();
  const provider = searchProvider(tool.key.split(":").at(-1) ?? "");
  if (!provider || tool.status !== "succeeded") return null;
  const output = result.safeParse(tool.output).data;
  if (!output || provider !== output.provider) return null;

  const seen = new Set<string>();
  const links = output.results.flatMap(({ title, url: href, snippet }) => {
    const url = webUrl(href);
    if (!url || seen.has(url.href)) return [];
    seen.add(url.href);
    return [{ url, title, snippet }];
  });
  return (
    <section aria-label={`${searchLabels[provider]} sources`}>
      <Body1Strong>Sources</Body1Strong>{" "}
      <Caption1 className={ui.muted}>
        {searchLabels[provider]} · “{output.query}”
      </Caption1>
      {links.length ? (
        <ol className={styles.sources}>
          {links.map(({ url, title, snippet }) => (
            <li key={url.href}>
              <WebLink url={url}>
                <bdi>{title || url.host}</bdi>
              </WebLink>{" "}
              <Caption1 className={ui.muted}>{url.host}</Caption1>
              {snippet && <Caption1 className={styles.snippet}>{snippet}</Caption1>}
            </li>
          ))}
        </ol>
      ) : (
        <div className={ui.muted}>No web links to display.</div>
      )}
    </section>
  );
}
