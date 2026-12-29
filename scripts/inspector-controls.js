(() => {
  // CDP assertions and DOM gestures only. No kernel, transport, fake responses or app handles.
  const q = selector => document.querySelector(selector);
  const has = text => document.body.innerText.includes(text);
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.startsWith(text));
  const picker = () => q('[name=timeline]');
  const choose = id => {
    picker().value = id;
    if (picker().value !== id) throw new Error('Timeline unavailable');
    picker().dispatchEvent(new Event('change'));
  };
  const layout = () => innerWidth === 360 && document.documentElement.scrollWidth <= innerWidth
    && document.body.scrollWidth <= innerWidth && matchMedia('(prefers-reduced-motion: reduce)').matches
    && [...document.querySelectorAll('input,select')].every(i => [...i.labels].some(label => label.innerText.trim()))
    && [...document.querySelectorAll('button')].every(b => b.innerText.trim())
    && [...document.querySelectorAll('main,main *')].every(el => {
      const style = getComputedStyle(el);
      return style.animationName === 'none' && style.transitionDuration === '0s' && style.scrollBehavior === 'auto';
    });
  const focused = id => document.activeElement.getAttribute('aria-labelledby') === id;
  const selected = id => picker().value === id && q('#status').textContent.includes(` · ${id} · `);
  const cause = () => JSON.parse([...document.querySelectorAll('h3')]
    .find(h => h.textContent.startsWith('Cause · ')).nextElementSibling.textContent);
  const detail = title => JSON.parse([...document.querySelectorAll('summary')]
    .find(h => h.textContent.startsWith(title)).nextElementSibling.textContent);
  const at = (position, revision, outcome = 'accepted') => {
    const [attempt, result] = q('.history [aria-current]').textContent.split('\n');
    const [decision, rev] = result.split(' · ');
    return attempt.startsWith(`p${position} · `) && decision === outcome && rev === `r${revision}`;
  };
  const pending = () => JSON.parse([...document.querySelectorAll('h3')]
    .find(h => h.textContent === 'Pending workers · 1').nextElementSibling.textContent);
  const fill = (title, value) => {
    const action = button(title);
    const inputs = action.form.querySelectorAll('input');
    if (!inputs.length) throw new Error('Missing form inputs');
    for (const input of inputs) input.value = value;
    action.focus();
  };
  const medals = (minimum, total, position = 1) => {
    const def = detail('Pinned definition');
    const entry = cause();
    const [head, cursor] = document.querySelectorAll('main > .columns > article');
    return def.id === 'MedalReview' && def.profile === 'reprise-core/1' && entry.timeline === picker().value
      && entry.recorded.kind === 'event' && entry.recorded.event.type === 'COUNT'
      && entry.recorded.event.minimum === minimum && at(position, 1)
      && q('.history [aria-current]').textContent.startsWith(`p${position} · COUNT`)
      && q('.history').children.length === position + 1
      && [head, cursor].every(panel => panel.querySelector('strong').textContent === 'r1 · counted'
        && JSON.parse(panel.querySelector('code').textContent).total === total)
      && detail('Private snapshot').actors[0].context.total === total;
  };
  return { q, has, button, picker, choose, layout, focused, selected, cause, detail, at, pending, fill, medals };
})()
