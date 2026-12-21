(() => {
  const status = () => document.getElementById('status').textContent;
  const click = label => [...document.querySelectorAll('button')].find(b => b.textContent.startsWith(label)).click();
  const check = text => { if (!status().includes(text)) throw new Error(text); };
  const select = id => {
    const picker = document.querySelector('[name=timeline]');
    picker.value = id;
    picker.dispatchEvent(new Event('change'));
  };
  const submit = (label, value) => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent === label);
    for (const input of button.form.querySelectorAll('input')) input.value = value;
    button.click();
  };
  check('confirmed'); check('r4');
  click('Verify from genesis'); check('verified');
  for (const [position, evidence] of ['inventory.reserve', 'R7', 'mail.confirm', 'M8'].entries()) {
    click(`p${position + 1} `);
    if (!document.body.innerText.includes(evidence)) throw new Error(evidence);
  }
  click('p1 '); click('Verify from r1'); check('3 entries recomputed');
  click('p0 '); click('Fork r0'); submit('Send RESERVE', 'A2');
  submit('Simulate success', 'fake-R'); click('Send CONFIRM'); submit('Simulate success', 'fake-M');
  check('confirmed');
  if (!document.body.innerText.includes('A2')) throw new Error('sandbox seat');
  select('booking/b42'); check('confirmed'); check('r4');
  if (!document.body.innerText.includes('A1')) throw new Error('original seat');
  select('order/o1'); click('p1 '); check('open.readyToShip'); click('Fork r1'); click('Send CANCEL'); check('cancel');
  select('proof/p1'); click('p1 '); check('r1'); click('p2 '); check('denied'); check('r1'); click('p3 '); check('r2');
  click('Fork r2'); submit('Simulate success', 'fake-proof'); check('ready');
  select('proof/p1'); click('p3 '); click('Fork r2'); submit('Advance clock', '10'); check('rendering');
})();
