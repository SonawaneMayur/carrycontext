// Search & Ask tab: search the project's chats and handoffs, and ask a question about them.
// DOM built with C.el only; result text is set as text, never as HTML.
(() => {
  const C = window.CarryContext;
  const { el } = C;

  C.addView({
    id: 'search',
    label: 'Search & Ask',
    render(box) {
      const input = el('input', { type: 'search', placeholder: 'Search sessions, or ask a question', 'aria-label': 'Search or ask', maxlength: '200', class: 'grow' });
      const useKeys = el('input', { type: 'checkbox', id: 'cc-use-keys' });
      const out = el('div');
      const answerBox = el('div', { class: 'panel' });
      const results = el('div');
      const doc = el('div', { class: 'panel' });

      const openFile = (file) => C.run('Opening', async () => {
        const r = await C.callTool('app_read_handoff', { file, ...C.projectArgs() });
        doc.replaceChildren(el('div', { class: 'row' }, el('button', { onclick: () => doc.replaceChildren() }, 'Close'), el('span', { class: 'muted' }, file)), C.renderMarkdown(r.text));
      });

      const showResults = (list) => {
        results.replaceChildren(...(list.length ? list.map((r) => {
          const b = el('button', { class: 'item', disabled: !r.file }, r.title || 'untitled', el('small', null, [(r.providers || []).join(', '), r.branch, C.day(r.at), r.partial ? 'partial match' : ''].filter(Boolean).join(' · ')), el('small', null, r.snippet || ''));
          if (r.file) b.addEventListener('click', () => openFile(r.file));
          return b;
        }) : [el('p', { class: 'muted' }, 'Nothing matches.')]));
      };

      const search = () => C.run('Searching', async () => {
        const q = input.value.trim();
        if (!q) return;
        answerBox.replaceChildren();
        const r = await C.callTool('app_search', { query: q, ...C.projectArgs() });
        showResults(r.results || []);
      });

      const askNow = () => C.run('Asking', async () => {
        const q = input.value.trim();
        if (!q) return;
        const r = await C.callTool('app_ask', { question: q, useApiKeys: useKeys.checked, ...C.projectArgs() });
        const parts = [el('h2', null, 'Answer'), el('p', { class: r.answered ? '' : 'muted' }, r.text)];
        if (r.answered) {
          parts.push(el('p', { class: 'muted' }, `Answered by ${r.model}`));
          for (const s of r.sources || []) {
            const b = el('button', { class: 'item', disabled: !s.file }, `[${s.tag}] ${s.title}`);
            if (s.file) b.addEventListener('click', () => openFile(s.file));
            parts.push(b);
          }
        }
        answerBox.replaceChildren(...parts);
      });

      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
      box.append(
        el('div', { class: 'row' }, input, el('button', { onclick: search }, 'Search'), el('button', { onclick: askNow }, 'Ask')),
        el('label', { class: 'row muted', for: 'cc-use-keys' }, useKeys, 'Use API keys from the environment'),
        out,
        answerBox,
        el('div', { class: 'split' }, el('div', { class: 'panel' }, results), doc),
      );
    },
  });
})();
