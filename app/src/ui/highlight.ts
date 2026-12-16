import hljs from 'highlight.js/lib/core';
import python from 'highlight.js/lib/languages/python';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import bash from 'highlight.js/lib/languages/bash';
import json from 'highlight.js/lib/languages/json';

hljs.registerLanguage('python', python);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('json', json);

export function highlight(code: HTMLElement, language: string) {
  if (!code.isConnected || !hljs.getLanguage(language)) return;
  const text = code.textContent || '';
  if (text.length <= 20000) code.innerHTML = hljs.highlight(text, { language }).value;
}
