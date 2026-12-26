/**
 * MainMenu auth gating (issue #68): "New Note" and "Tag
 * Management" lead to write flows — they must not be offered
 * to anonymous visitors. "View Notes" is hidden too: /notes
 * redirects anonymous visitors to /bible, making the link a
 * dead end for them.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import MainMenu from './MainMenu';
import { useBibleStore, initialState } from '../store';
import {
  useAuthStore,
  initialState as authInitialState,
} from '../stores/authStore';

vi.mock('./AddStandaloneNoteModal', () => ({
  default: () => null,
}));

const defaultProps = {
  opened: true,
  onClose: vi.fn(),
  colorScheme: 'light' as const,
  toggleColorScheme: vi.fn(),
};

const renderMenu = () =>
  render(
    <MemoryRouter>
      <MainMenu {...defaultProps} />
    </MemoryRouter>
  );

describe('MainMenu auth gating (issue #68)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useBibleStore.setState(initialState);
    useAuthStore.setState(authInitialState);
  });

  it('hides write affordances for anonymous visitors', () => {
    renderMenu();

    expect(screen.queryByText('New Note'))
      .not.toBeInTheDocument();
    expect(screen.queryByText('Tag Management'))
      .not.toBeInTheDocument();
    // /notes redirects anonymous visitors to /bible — the
    // link is a dead end for them.
    expect(screen.queryByText('View Notes'))
      .not.toBeInTheDocument();
    // Read-only navigation stays visible. Explore is hidden
    // until the feature is ready.
    expect(screen.getByText('Read Bible')).toBeInTheDocument();
    expect(screen.queryByText('Explore'))
      .not.toBeInTheDocument();
    // The sharing inbox and saved notes are account-owned —
    // hidden like the write affordances.
    expect(screen.queryByText('Shared with me'))
      .not.toBeInTheDocument();
    expect(screen.queryByText('Bookmarks'))
      .not.toBeInTheDocument();
  });

  it('shows write affordances when authenticated', () => {
    useAuthStore.setState({
      token: 'test-token',
      user: { username: 'testuser' },
      isAuthenticated: true,
    });

    renderMenu();

    expect(screen.getByText('View Notes')).toBeInTheDocument();
    expect(screen.getByText('New Note')).toBeInTheDocument();
    expect(screen.getByText('Tag Management'))
      .toBeInTheDocument();
    expect(screen.queryByText('Explore'))
      .not.toBeInTheDocument();
    expect(screen.getByText('Shared with me'))
      .toBeInTheDocument();
    expect(screen.getByText('Bookmarks'))
      .toBeInTheDocument();
  });
});
