import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { CopyRegular } from "@fluentui/react-icons";
import { memo, type ReactNode, useRef } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { useAction } from "../../hooks";
import { ErrorState } from "../../ui";

const useStyles = makeStyles({
  answer: {
    minWidth: 0,
    overflowWrap: "anywhere",
    "& > :first-child": { marginTop: 0 },
    "& > :last-child": { marginBottom: 0 },
    "& p, & ul, & ol": { marginBlock: tokens.spacingVerticalS },
    "& blockquote": {
      marginInline: 0,
      paddingInlineStart: tokens.spacingHorizontalM,
      borderInlineStartColor: tokens.colorNeutralStroke1,
      borderInlineStartStyle: "solid",
      borderInlineStartWidth: tokens.strokeWidthThick,
      color: tokens.colorNeutralForeground2,
    },
    "& table": { display: "block", overflowX: "auto", borderCollapse: "collapse" },
    "& th, & td": {
      border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
      padding: tokens.spacingHorizontalS,
    },
    "& code": { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
    "& :not(pre) > code": {
      backgroundColor: tokens.colorNeutralBackground3,
      paddingInline: tokens.spacingHorizontalXXS,
      borderRadius: tokens.borderRadiusSmall,
    },
    "& .hljs-comment, & .hljs-quote": { color: tokens.colorNeutralForeground2, fontStyle: "italic" },
    "& .hljs-keyword, & .hljs-selector-tag, & .hljs-literal": {
      color: tokens.colorPalettePurpleForeground2,
      fontWeight: tokens.fontWeightSemibold,
    },
    "& .hljs-string, & .hljs-addition, & .hljs-regexp": { color: tokens.colorPaletteGreenForeground1 },
    "& .hljs-title, & .hljs-type, & .hljs-built_in, & .hljs-attr": { color: tokens.colorBrandForeground1 },
    "& .hljs-number, & .hljs-variable, & .hljs-deletion": { color: tokens.colorPaletteDarkOrangeForeground1 },
  },
  block: {
    marginBlock: tokens.spacingVerticalM,
    padding: tokens.spacingHorizontalS,
    backgroundColor: tokens.colorNeutralBackground3,
    borderRadius: tokens.borderRadiusLarge,
  },
  copy: { display: "flex", justifyContent: "flex-end" },
  code: { margin: 0, padding: tokens.spacingHorizontalXS, overflowX: "auto", whiteSpace: "pre" },
});

export function CopyButton({ text, code }: { text: () => string; code?: boolean }) {
  const copy = useAction(
    async () => {
      if (!navigator.clipboard)
        throw new Error("Clipboard unavailable. Select the text and copy it manually.");
      await navigator.clipboard.writeText(text());
    },
    [],
    "Copied to clipboard",
  );
  return (
    <>
      <Button
        size="small"
        appearance="subtle"
        icon={<CopyRegular />}
        aria-label={code ? "Copy code" : "Copy message"}
        disabled={copy.isPending}
        onClick={() => copy.mutate()}
      >
        {code ? "Copy code" : "Copy"}
      </Button>
      {copy.error && <ErrorState error={copy.error} />}
    </>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const styles = useStyles();
  const source = useRef<HTMLPreElement>(null);
  return (
    <div className={styles.block}>
      <div className={styles.copy}>
        <CopyButton code text={() => source.current?.textContent.replace(/\n$/, "") ?? ""} />
      </div>
      <pre className={styles.code} ref={source}>
        {children}
      </pre>
    </div>
  );
}

const components: Components = {
  pre: CodeBlock,
  h1: "h3",
  h2: "h3",
  img: ({ alt }) => <span>{alt ? `[Image omitted: ${alt}]` : "[Image omitted]"}</span>,
  a: ({ href, children }) => {
    if (!href || !/^https?:\/\//i.test(href)) return <>{children}</>;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  },
};

// Reuse the registered grammars across partial responses and history entries.
const highlight = rehypeHighlight();
const plugins = [() => highlight];

export const Markdown = memo(function Markdown({ content }: { content: string }) {
  const styles = useStyles();
  return (
    <div className={styles.answer}>
      <ReactMarkdown skipHtml components={components} remarkPlugins={[remarkGfm]} rehypePlugins={plugins}>
        {content}
      </ReactMarkdown>
    </div>
  );
});
