import { describe, expect, it } from 'vitest';
import { render } from 'preact';
import { Button } from './Button';
import { Field, controlClass } from './Field';
import { Chip, Badge } from './Chip';
import { Card } from './Card';

// Minimal DOM: preact renders into jsdom (vitest environment).
function into(node: preact.JSX.Element): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  render(node, host);
  return host;
}

describe('kit Button', () => {
  it('renders a primary button by default', () => {
    const host = into(<Button>Run</Button>);
    const b = host.querySelector('button')!;
    expect(b.textContent).toBe('Run');
    expect(b.className).toContain('btnPrimary');
    expect(b.getAttribute('type')).toBe('button');
  });
  it('renders an anchor when href is given', () => {
    const host = into(<Button href="/inbox">Inbox</Button>);
    const a = host.querySelector('a')!;
    expect(a.getAttribute('href')).toBe('/inbox');
    expect(a.className).toContain('btn');
  });
  it('applies variant and size classes', () => {
    const host = into(<Button variant="danger" size="icon" ariaLabel="Delete" />);
    const b = host.querySelector('button')!;
    expect(b.className).toContain('btnDanger');
    expect(b.className).toContain('btnIcon');
    expect(b.getAttribute('aria-label')).toBe('Delete');
  });
  it('loading disables and keeps the label (no layout shift)', () => {
    const host = into(<Button loading>Saving</Button>);
    const b = host.querySelector('button')!;
    expect(b.disabled).toBe(true);
    expect(b.getAttribute('data-loading')).toBe('true');
    expect(b.textContent).toBe('Saving');
  });
});

describe('kit Field', () => {
  it('labels the control and shows the hint', () => {
    const host = into(
      <Field label="Description" htmlFor="d" hint="one line">
        <input id="d" class={controlClass} />
      </Field>,
    );
    expect(host.querySelector('label')!.textContent).toBe('Description');
    expect(host.querySelector('label')!.getAttribute('for')).toBe('d');
    expect(host.textContent).toContain('one line');
  });
  it('shows the error with role=alert instead of the hint', () => {
    const host = into(
      <Field label="Description" error="required">
        <input class={controlClass} aria-invalid="true" />
      </Field>,
    );
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('required');
  });
});

describe('kit Chip and Badge', () => {
  it('maps tones to classes', () => {
    const host = into(<Chip tone="ok">active</Chip>);
    const c = host.querySelector('span')!;
    expect(c.textContent).toBe('active');
    expect(c.className).toContain('chipOk');
  });
  it('badge hides at zero', () => {
    expect(into(<Badge n={0} label="waiting" />).querySelector('span')).toBeNull();
    const host = into(<Badge n={3} label="3 waiting" />);
    expect(host.querySelector('span')!.textContent).toBe('3');
  });
});

describe('kit Card', () => {
  it('renders a bordered panel without a shadow class', () => {
    const host = into(<Card>body</Card>);
    const c = host.querySelector('section')!;
    expect(c.className).toContain('card');
    expect(c.className).not.toMatch(/shadow/);
  });
});
