import '@testing-library/jest-dom';
import { act, render, fireEvent } from '@testing-library/react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import NoteForm from './NoteForm';
import { mockDomApis } from '../__tests__/helpers';

vi.mock('./RichTextEditor', async () => ({
  default: (
    await import('../__tests__/mocks/RichTextEditorStub')
  ).default,
}));

// Regression: pressing Enter at the bottom of the mobile note
// editor made the toolbar jump up and down — the tag row's
// scroll-driven collapse resized the editor, the resize fired
// scroll events, and those flipped the row straight back.
describe('NoteForm tag row scroll collapse', () => {
  let now = 1_000_000;

  beforeEach(() => {
    mockDomApis();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const setup = () => {
    const { container, getByLabelText } = render(
      <NoteForm
        tags={[]}
        onSubmit={vi.fn()}
        submitText="Save"
        onTagDropdownOpen={vi.fn()}
        fillHeight
      />
    );
    const row = container.querySelector(
      '[data-tag-row-hidden]'
    ) as HTMLElement;
    const scroller = getByLabelText('Note');
    const scrollTo = (top: number) => {
      scroller.scrollTop = top;
      act(() => {
        fireEvent.scroll(scroller);
      });
    };
    // Let the mount-time settle window lapse.
    now += 1000;
    return { row, scroller, scrollTo };
  };

  it('hides on user scroll down, shows on scroll up', () => {
    const { row, scrollTo } = setup();
    scrollTo(0);
    scrollTo(100);
    expect(row).toHaveAttribute('data-tag-row-hidden', 'true');
    now += 1000;
    scrollTo(40);
    expect(row).toHaveAttribute('data-tag-row-hidden', 'false');
  });

  it('ignores the caret scroll caused by typing Enter', () => {
    const { row, scroller, scrollTo } = setup();
    scrollTo(0);
    fireEvent.keyDown(scroller, { key: 'Enter' });
    scrollTo(30);
    expect(row).toHaveAttribute('data-tag-row-hidden', 'false');
  });

  it('does not flip back on layout-induced scroll', () => {
    const { row, scrollTo } = setup();
    scrollTo(0);
    scrollTo(100);
    expect(row).toHaveAttribute('data-tag-row-hidden', 'true');
    // The collapse grows the editor; the browser clamps
    // scrollTop, firing a scroll event nobody asked for.
    now += 100;
    scrollTo(60);
    expect(row).toHaveAttribute('data-tag-row-hidden', 'true');
  });
});
