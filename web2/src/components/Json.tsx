import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { asJson, jsonTokens, type JsonToken } from '../json';
import { tomlTokens } from '../toml';
import { pretty } from '../format';
import { copyText } from '../clipboard';
import styles from './Json.module.css';

/**
 * A value in a <pre>: JSON with its keys, strings, numbers and literals
 * coloured, anything else as plain text. A copy button sits at the block's
 * top-right corner.
 */
export function Json({ value, class: cls }: { value: unknown; class?: string }) {
  const text = asJson(value);
  if (text === null) return <CopyPre text={pretty(value)} class={cls} />;
  return <Tokens tokens={jsonTokens(text)} class={cls} />;
}

/** TOML in a <pre>, its keys and values coloured as JSON's are. */
export function Toml({ text, class: cls }: { text: string; class?: string }) {
  return <Tokens tokens={tomlTokens(text)} class={cls} />;
}

function Tokens({ tokens, class: cls }: { tokens: JsonToken[]; class?: string }) {
  const text = tokens.map((t) => t.text).join('');
  return (
    <CopyPre
      text={text}
      class={cls}
      body={
        <>
          {tokens.map((t, i) => (t.kind === 'space' ? t.text : <span key={i} class={styles[t.kind]}>{t.text}</span>))}
        </>
      }
    />
  );
}

/** A <pre> with a copy button at its top-right corner. */
function CopyPre({ text, class: cls, body }: { text: string; class?: string; body?: ComponentChildren }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <div class={styles.wrap}>
      <pre class={cls}>{body ?? text}</pre>
      <button
        type="button"
        class={styles.copy}
        aria-label="Copy as text"
        title="Copy as text"
        onClick={() => void copyText(text).then((ok) => setState(ok ? 'copied' : 'failed'))}
      >
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Failed' : 'Copy'}
      </button>
    </div>
  );
}
