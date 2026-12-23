import React, {
  useState,
  useEffect,
  useMemo,
  useRef,
} from "react";
import {
  ScrollArea,
  Center,
  Loader,
  Box,
  Alert,
  Text,
  Stack,
  Title,
} from "@mantine/core";
import { IconAlertCircle } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { useBibleStore, type Translation } from "../store";
import {
  getVersesInChapter,
  fetchHeadingsOnly,
  prefetchAudioUrl,
  prefetchAdjacentChapters,
  getChapters,
  getAdjacentChapters,
  type SectionHeading,
  RateLimitError,
  ProviderError,
  BookNotInFilesetError,
} from "../api";
import Verse from "./Verse";
import SectionHeadingComponent from "./SectionHeading";
import CopyrightNotice from "./CopyrightNotice";
import { AUDIO_PLAYER_HEIGHT } from "../utils/audioUtils";
import {
  HEADER_HEIGHT,
  FOOTER_HEIGHT,
} from "../utils/layoutChrome";
import { shallow } from 'zustand/shallow';
import { useNavigate } from 'react-router-dom';
import {
  getTestament,
  localizedBookName,
  buildBiblePath,
  sizeToCoverage,
  type Testament,
} from '../utils/bibleUtils';
import { useActiveStructure } from '../hooks/useBookName';
import {
  groupFilesets,
  resolveAudioFileset,
  resolveTextFileset,
} from '../utils/filesetGroups';
import { verseDomId } from '../utils/verseRefs';
import { useChapterSwipe } from '../hooks/useChapterSwipe';
import { getCachedVerses } from '../utils/cacheManager';
import { localizedErrorText } from '../i18n/errorText';
import { captureHandledError } from '../utils/errorReporter';
import * as Sentry from '@sentry/react';
import i18n from '../i18n';

/**
 * First 'bible'-scoped verse whose element is at least partially
 * visible below the top edge of the scroll viewport. Verse ids
 * look like `verse-bible-jhn-3-16` — the last segment is the
 * verse number. `topInset` shifts the measurement line down so a
 * verse still hidden behind the overlaying header is not
 * reported while it cannot actually be read.
 */
const firstVisibleVerse = (
  viewport: HTMLElement,
  topInset = 0,
): number | null => {
  const top = viewport.getBoundingClientRect().top + topInset;
  const elements = viewport.querySelectorAll(
    '[id^="verse-bible-"]'
  );
  for (const el of Array.from(elements)) {
    if (el.getBoundingClientRect().bottom > top) {
      const verse = Number(el.id.split('-').pop());
      return Number.isNaN(verse) ? null : verse;
    }
  }
  return null;
};

// Deferred scrolls can outlive the DOM: an unmounted component
// (or a torn-down test environment, where `document` is removed
// from globals entirely) must not crash the pending timer.
const scrollToIdDeferred = (id: string, smooth = false): void => {
  setTimeout(() => {
    globalThis.document
      ?.getElementById(id)
      ?.scrollIntoView({
        block: 'start',
        ...(smooth ? { behavior: 'smooth' as const } : {}),
      });
  }, 50);
};

// Settle delay before a network-bound chapter fetch fires.
// It applies ONLY to rapid chapter hopping (e.g. swipe
// navigation): firing a request for every chapter passed
// through would burn the provider's rate limit on
// intermediate chapters and can block the one the user lands
// on. A lone navigation after a pause — or a cached/bundled
// (KJV) chapter — fetches at once; see isRapidScan.
const CHAPTER_SETTLE_MS = 300;

// Rapid-scan window: a chapter navigation counts as part of
// a scan when the previous chapter-load effect ran less than
// this long ago. Hops inside the window keep the settle
// delay; a lone navigation after a pause fetches at once.
const RAPID_NAV_MS = 1000;

/**
 * Record a chapter-load effect run and say whether it belongs
 * to a rapid scan. The ref is updated on every call, so
 * consecutive hops keep counting as rapid until the user
 * pauses — and the first run after mount is never rapid.
 */
function isRapidScan(lastRunRef: { current: number }): boolean {
  const now = Date.now();
  const rapid = now - lastRunRef.current < RAPID_NAV_MS;
  lastRunRef.current = now;
  return rapid;
}

const PassageView = () => {
  const { t } = useTranslation();
  const {
    activeBookId,
    activeChapter,
    activeTextFilesetId,
    activeAudioFilesetId,
    showAudioPlayer,
    translations,
  } = useBibleStore(
    (state) => ({
      activeBookId: state.activeBookId,
      activeChapter: state.activeChapter,
      activeTextFilesetId: state.activeTextFilesetId,
      activeAudioFilesetId: state.activeAudioFilesetId,
      showAudioPlayer: state.showAudioPlayer,
      translations: state.translations,
    }),
    shallow
  );
  // Subscribe to the active structure so the localized header
  // name swaps atomically when a fresher structure lands.
  useActiveStructure();
  const activeBookName = localizedBookName(activeBookId) ?? activeBookId;
  const [verses, setVerses] = useState<
    { verse: number; text: string }[]
  >([]);
  const [headings, setHeadings] = useState<SectionHeading[]>([]);
  const [headingsOnlyMode, setHeadingsOnlyMode] = useState(false);
  const [tocEntries, setTocEntries] = useState<
    { chapter: number; headings: SectionHeading[] }[]
  >([]);
  const [tocLoading, setTocLoading] = useState(false);
  const pendingScrollHeadingRef = useRef<number | null>(null);
  // True until the first chapter fetch succeeds — reading-position
  // restore from persisted state only applies to that load.
  const initialLoadRef = useRef(true);
  // Last time the chapter fetch / audio prefetch effects ran:
  // navigations inside RAPID_NAV_MS of the previous run count
  // as a rapid scan and keep the settle delay.
  const lastChapterFetchAtRef = useRef(0);
  const lastAudioPrefetchAtRef = useRef(0);
  const tocAbortRef = useRef(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  // Swipe target, separate from the scroll viewport: it wraps
  // EVERY render branch (loader, error, outline, verses) so a
  // swipe during a chapter load still turns the chapter —
  // the fetch's settle delay drops intermediate hops anyway.
  const swipeRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [isRateLimitError, setIsRateLimitError] = useState(false);
  const [isProviderError, setIsProviderError] = useState(false);

  // Swipe left/right on the passage turns to the next/previous
  // chapter — always armed, including while a chapter loads.
  useChapterSwipe(swipeRef, true);

  const getTestamentMismatchHint = (
    filesetId: string | null,
    tls: Translation[],
  ): string | null => {
    if (!filesetId || filesetId === 'ENGKJV') return null;
    const testament = getTestament(activeBookId);
    if (!testament) return null;
    const fileset = tls
      .flatMap((t) => t.filesets)
      .find((f) => f.id === filesetId);
    let coveredTestaments: Testament[] | null = null;
    let selectionLabel = filesetId;
    if (fileset) {
      coveredTestaments = sizeToCoverage(fileset.size).testaments;
    } else {
      // The stored id may be a grouped product id — read the
      // option's byTestament coverage for the hint instead.
      for (const t of tls) {
        const text = groupFilesets(t).text;
        if (
          text &&
          (text.id === filesetId ||
            text.members.includes(filesetId))
        ) {
          coveredTestaments = (
            ['OT', 'NT'] as Testament[]
          ).filter((x) => text.byTestament[x]);
          selectionLabel = t.name;
          break;
        }
      }
    }
    if (
      !coveredTestaments ||
      coveredTestaments.length === 0 ||
      coveredTestaments.includes(testament)
    ) {
      return null;
    }
    const covered = coveredTestaments.includes('NT')
      ? i18n.t('books:testament.nt')
      : i18n.t('books:testament.ot');
    const needed =
      testament === 'OT'
        ? i18n.t('books:testament.ot')
        : i18n.t('books:testament.nt');
    return t('passage.mismatchHint', {
      label: selectionLabel,
      covered,
      needed,
    });
  };

  const enterHeadingsOnlyMode = async (
    currentHeadings: SectionHeading[]
  ) => {
    tocAbortRef.current = false;
    setHeadingsOnlyMode(true);
    setTocEntries([{ chapter: activeChapter, headings: currentHeadings }]);

    const textFilesetId = resolveTextFileset(
      activeTextFilesetId,
      activeBookId,
      translations,
    );
    if (!textFilesetId || textFilesetId === 'ENGKJV') return;

    setTocLoading(true);
    const allChapters = getChapters(activeBookId);
    const totalChapters = allChapters.length;

    const forwardEnd = Math.min(activeChapter + 30, totalChapters);
    for (let ch = activeChapter + 1; ch <= forwardEnd; ch++) {
      if (tocAbortRef.current) {
        setTocLoading(false);
        return;
      }
      try {
        const h = await fetchHeadingsOnly(
          activeBookId, ch, textFilesetId
        );
        if (tocAbortRef.current) {
          setTocLoading(false);
          return;
        }
        if (h.length > 0) {
          setTocEntries((prev) => [
            ...prev, { chapter: ch, headings: h },
          ]);
        }
      } catch { /* silent */ }
    }

    const backwardStart = Math.max(activeChapter - 15, 1);
    for (let ch = activeChapter - 1; ch >= backwardStart; ch--) {
      if (tocAbortRef.current) {
        setTocLoading(false);
        return;
      }
      try {
        const h = await fetchHeadingsOnly(
          activeBookId, ch, textFilesetId
        );
        if (tocAbortRef.current) {
          setTocLoading(false);
          return;
        }
        if (h.length > 0) {
          setTocEntries((prev) => [
            ...prev, { chapter: ch, headings: h },
          ]);
        }
      } catch { /* silent */ }
    }

    if (!tocAbortRef.current) {
      setTocLoading(false);
    }
  };

  const handleTocHeadingClick = (
    chapter: number,
    beforeVerse: number
  ) => {
    tocAbortRef.current = true;
    if (chapter === activeChapter) {
      setHeadingsOnlyMode(false);
      scrollToIdDeferred(`section-heading-${beforeVerse}`, true);
    } else {
      pendingScrollHeadingRef.current = beforeVerse;
      setHeadingsOnlyMode(false);
      void navigate(buildBiblePath(activeBookId, chapter));
    }
  };

  // The stored selections may be grouped product ids — resolve
  // them to the concrete fileset covering this book's testament.
  // These are memoized strings: depending on the raw
  // `translations` array instead would refire the chapter fetch
  // on every translation-list refresh (new array identity).
  const resolvedTextFilesetId = useMemo(
    () =>
      resolveTextFileset(
        activeTextFilesetId,
        activeBookId,
        translations,
      ),
    [activeTextFilesetId, activeBookId, translations]
  );
  // Fall back to null — not the raw selection — when the
  // resolver fails: a stored grouped product id is not routable
  // as a fileset_id (prefetchAudioUrl guards on null).
  const resolvedAudioFilesetId = useMemo(
    () =>
      resolveAudioFileset(
        activeAudioFilesetId,
        activeBookId,
        translations,
        activeTextFilesetId,
      )?.filesetId ?? null,
    [
      activeAudioFilesetId,
      activeTextFilesetId,
      activeBookId,
      translations,
    ]
  );

  useEffect(() => {
    const textFilesetId = resolvedTextFilesetId;
    if (!textFilesetId) {
      // No text selection at all (audio-only translation) —
      // stop the spinner instead of waiting on a fetch that
      // can never run.
      setVerses([]);
      setHeadings([]);
      setLoading(false);
      return;
    }

    // Guard against out-of-order responses: jumping ch1 -> ch4 ->
    // ch3 fires overlapping requests and the last one to resolve
    // must not render over the currently selected chapter.
    let cancelled = false;

    tocAbortRef.current = true;
    setHeadingsOnlyMode(false);
    setTocEntries([]);
    setTocLoading(false);
    setLoading(true);
    setFetchError(null);
    setIsRateLimitError(false);
    setIsProviderError(false);
    const fetchChapter = () => {
      // Route-perf span — nests under the active route
      // transaction when tracing is on; a no-op wrapper when
      // Sentry was never initialized.
      Sentry.startSpan(
        {
          name: `chapter ${activeBookId} ${activeChapter}`,
          op: 'bible.chapter.load',
          attributes: { filesetId: textFilesetId },
        },
        () =>
          getVersesInChapter(
            activeBookId, activeChapter, textFilesetId
          ),
      )
      .then((result) => {
        if (cancelled) return;
        setVerses(result.verses);
        setHeadings(result.headings);
        setLoading(false);

        const pendingVerse = pendingScrollHeadingRef.current;
        if (pendingVerse !== null) {
          pendingScrollHeadingRef.current = null;
          scrollToIdDeferred(`section-heading-${pendingVerse}`, true);
        }

        // Consume a pending reading-position restore (set by
        // prepareBookSwitch on book switch). The verse is
        // scrolled into view without selecting it. Clear it only
        // when it matches this book+chapter — a pending position
        // for another book must survive an unrelated load that
        // happens to resolve first.
        const pendingPosition =
          useBibleStore.getState().pendingScrollVerse;
        const isPendingMatch =
          pendingPosition !== null &&
          pendingPosition.bookId === activeBookId &&
          pendingPosition.chapter === activeChapter;
        let restoreVerse = isPendingMatch
          ? pendingPosition.verse
          : null;
        if (isPendingMatch) {
          useBibleStore.getState().setPendingScrollVerse(null);
        }
        // Cold load (reload / direct URL): nothing queued a
        // scroll, so restore the persisted position — but only
        // on the first chapter rendered after mount. Later
        // navigations within this mount (next/prev chapter)
        // must land at the top, and a URL-selected verse
        // already scrolls itself into view.
        if (restoreVerse === null && initialLoadRef.current) {
          const state = useBibleStore.getState();
          const hasUrlSelection =
            state.verseSelection?.scope === 'bible' &&
            state.verseSelection.refs.length > 0;
          const saved = state.readingPositions[activeBookId];
          if (
            !hasUrlSelection &&
            saved?.chapter === activeChapter &&
            saved.verse > 1
          ) {
            restoreVerse = saved.verse;
          }
        }
        initialLoadRef.current = false;
        if (restoreVerse !== null) {
          scrollToIdDeferred(
            verseDomId('bible', {
              bookId: activeBookId,
              chapter: activeChapter,
              verse: restoreVerse,
            })
          );
        }

        // Persist the position the user landed on. Scroll events
        // refine the verse afterwards.
        useBibleStore
          .getState()
          .syncReadingPosition(
            activeBookId,
            activeChapter,
            restoreVerse ?? 1
          );



        // Prefetch adjacent chapters (parallel) — the resolver
        // handles adjacent chapters that cross a book boundary.
        // Read the latest selection straight from the store so
        // `translations` doesn't need to be an effect dep.
        const {
          activeTextFilesetId: storedTextId,
          translations: tls,
        } = useBibleStore.getState();
        void prefetchAdjacentChapters(
          activeBookId,
          activeChapter,
          textFilesetId,
          (b) => resolveTextFileset(storedTextId, b, tls),
        );
      })
      .catch((error) => {
        if (cancelled) return;
        console.error(error);
        captureHandledError(error, 'Chapter fetch', {
          book: activeBookId,
          chapter: activeChapter,
          textFilesetId,
          audioFilesetId:
            useBibleStore.getState().activeAudioFilesetId,
        });
        const isRateLimit = error instanceof RateLimitError;
        setIsRateLimitError(isRateLimit);
        // BookNotInFilesetError is a ProviderError subclass but
        // means a coverage gap — it must show the mismatch hint,
        // not the "Provider Unavailable" title.
        setIsProviderError(
          error instanceof ProviderError &&
            !(error instanceof BookNotInFilesetError),
        );
        setFetchError(
          localizedErrorText(error)
        );
        setVerses([]);
        setHeadings([]);
        setLoading(false);
      });
    };
    const settled =
      textFilesetId === 'ENGKJV' ||
      getCachedVerses(
        activeBookId, activeChapter, textFilesetId
      ) !== null;
    // Unconditional: every effect run restarts the rapid-scan
    // window, settled or not, so a pause still ends a scan.
    const rapid = isRapidScan(lastChapterFetchAtRef);
    const immediate = settled || !rapid;
    const timer = immediate
      ? undefined
      : setTimeout(fetchChapter, CHAPTER_SETTLE_MS);
    if (immediate) fetchChapter();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    activeBookId,
    activeChapter,
    resolvedTextFilesetId,
  ]);

  // Audio prefetch lives in its own effect: switching only the
  // audio version must not refire the text fetch above (which
  // would flash the loader, reset the scroll, and overwrite the
  // saved reading position).
  useEffect(() => {
    const prefetch = () => {
      // Prefetch current chapter audio — the oracle gates on
      // the AUDIO fileset's own bible coverage, resolved via
      // the live translations list.
      void prefetchAudioUrl(
        activeBookId,
        activeChapter,
        resolvedAudioFilesetId,
        useBibleStore.getState().translations,
      );

      // Prefetch the next chapter's audio — via
      // getAdjacentChapters so a book boundary (REV.22 →
      // MAT.1) doesn't produce a bogus `REV.23` request. The
      // audio fileset is re-resolved for the neighbor book
      // since testament-split products need the member for
      // THAT book.
      const { next } =
        getAdjacentChapters(activeBookId, activeChapter);
      if (next) {
        const {
          activeAudioFilesetId: storedAudioId,
          activeTextFilesetId: storedTextId,
          translations: tls,
        } = useBibleStore.getState();
        void prefetchAudioUrl(
          next.bookId,
          next.chapter,
          resolveAudioFileset(
            storedAudioId,
            next.bookId,
            tls,
            storedTextId,
          )?.filesetId ?? null,
          tls,
        );
      }
    };
    // Same settle gate as the text fetch above: audio URLs
    // must not be requested for every chapter hopped through.
    // A lone navigation after a pause prefetches at once.
    const rapid = isRapidScan(lastAudioPrefetchAtRef);
    const timer = rapid
      ? setTimeout(prefetch, CHAPTER_SETTLE_MS)
      : undefined;
    if (!rapid) prefetch();
    return () => clearTimeout(timer);
  }, [activeBookId, activeChapter, resolvedAudioFilesetId]);

  // Debounced first-verse-in-view tracking: keeps the saved
  // reading position accurate enough for scroll restoration.
  // The viewport only exists once the verse list is rendered.
  useEffect(() => {
    if (loading || headingsOnlyMode) return;
    const viewport = viewportRef.current;
    if (!viewport) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const handleScroll = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // The header overlays the viewport — verses scrolling
        // behind it are not readable, so measure below it.
        // getState() keeps this non-reactive (no re-render on
        // every bar toggle).
        const verse = firstVisibleVerse(
          viewport,
          useBibleStore.getState().headerVisible
            ? HEADER_HEIGHT
            : 0,
        );
        if (verse === null) return;
        const {
          activeBookId: bookId,
          activeChapter: chapter,
        } = useBibleStore.getState();
        useBibleStore
          .getState()
          .syncReadingPosition(bookId, chapter, verse);
      }, 400);
    };

    viewport.addEventListener('scroll', handleScroll, {
      passive: true,
    });
    return () => {
      clearTimeout(timer);
      viewport.removeEventListener('scroll', handleScroll);
    };
  }, [loading, headingsOnlyMode]);

  if (loading) {
    return (
      <Box ref={swipeRef} h="100%">
        <Center h="80vh">
          <Loader size="lg" />
        </Center>
      </Box>
    );
  }

  // Not gated on a non-KJV fileset: a missing KJV chapter or a
  // failed bundled load must show the hint too, not a blank page.
  const showEmptyHint =
    fetchError !== null || verses.length === 0;

  if (showEmptyHint) {
    const mismatchHint = getTestamentMismatchHint(
      resolvedTextFilesetId,
      translations,
    );
    const rateLimitHint = t('passage.rateLimitHint');
    const providerHint = t('passage.providerHint');
    const genericHint = t('passage.genericHint');
    return (
      <Box ref={swipeRef} h="100%">
        <ScrollArea h="100%">
          <Box
            p="md"
            pt={HEADER_HEIGHT + 16}
            pb={
              FOOTER_HEIGHT +
              (showAudioPlayer ? AUDIO_PLAYER_HEIGHT : 0)
            }
          >
            <Alert
              icon={<IconAlertCircle size={16} />}
            title={
              isRateLimitError
                ? t('passage.rateLimitTitle')
                : isProviderError
                ? t('passage.providerTitle')
                : fetchError
                ? t('passage.loadFailed')
                : t('passage.noContent', {
                    book: activeBookName,
                    chapter: activeChapter,
                  })
            }
            color={
              isRateLimitError || isProviderError
                ? 'yellow'
                : 'orange'
            }
          >
            <Stack spacing="xs">
              {fetchError && (
                <Text size="sm">{fetchError}</Text>
              )}
              <Text size="sm">
                {isRateLimitError
                  ? rateLimitHint
                  : (mismatchHint ??
                      (isProviderError
                        ? providerHint
                        : genericHint))}
              </Text>
            </Stack>
            </Alert>
          </Box>
        </ScrollArea>
      </Box>
    );
  }

  if (headingsOnlyMode) {
    return (
      <Box ref={swipeRef} h="100%">
        <ScrollArea h="100%">
        <Box
          px={10}
          pt={HEADER_HEIGHT + 16}
          pb={
            FOOTER_HEIGHT +
            (showAudioPlayer ? AUDIO_PLAYER_HEIGHT : 0)
          }
        >
          <Title order={5} color="dimmed" mb="xs">
            {t('passage.sectionOutline', { book: activeBookName })}
          </Title>
          {[...tocEntries]
            .sort((a, b) => a.chapter - b.chapter)
            .map(({ chapter, headings: chHeadings }) => (
            <React.Fragment key={chapter}>
              <Text
                size="xs"
                color="dimmed"
                mt="sm"
                mb={0}
                px={0}
                sx={{ opacity: 0.7, fontWeight: 600 }}
              >
                {t('passage.chapterN', { chapter })}
              </Text>
              {chHeadings.map((h, index) => (
                <SectionHeadingComponent
                  // Several headings can share before_verse,
                  // so the index keeps the key unique.
                  key={`${chapter}-${h.before_verse}-${index}`}
                  text={h.text}
                  onClick={() =>
                    handleTocHeadingClick(chapter, h.before_verse)
                  }
                />
              ))}
            </React.Fragment>
          ))}
            {tocLoading && (
              <Center py="md">
                <Loader size="sm" />
              </Center>
            )}
          </Box>
        </ScrollArea>
      </Box>
    );
  }

  return (
    <Box ref={swipeRef} h="100%">
      <ScrollArea
        key={`${activeBookId}:${activeChapter}`}
        h="100%"
        viewportRef={viewportRef}
      >
      {/* Header/footer/player clearance lives INSIDE the
          scrolled content: the bars overlay the viewport and
          slide away without resizing it, so the text never
          reflows (jumps) when they toggle. scrollMarginTop
          keeps scrollIntoView targets below the header. */}
      <Box
        pt={HEADER_HEIGHT}
        pb={
          FOOTER_HEIGHT +
          (showAudioPlayer ? AUDIO_PLAYER_HEIGHT : 0)
        }
        sx={{
          // Margins mirror the pt/pb above so center/nearest
          // scrollIntoView targets also clear the chrome on
          // short viewports (mobile landscape).
          '& [id^="verse-bible-"], & [id^="section-heading-"]': {
            scrollMarginTop: HEADER_HEIGHT,
            scrollMarginBottom:
              FOOTER_HEIGHT +
              (showAudioPlayer ? AUDIO_PLAYER_HEIGHT : 0),
          },
        }}
        data-verse-scope="bible"
      >
        {verses.map((verse) => {
          // Several headings may share one anchor — e.g. the
          // ESV Psalm 18 superscription sits at before_verse 1
          // alongside the section heading. Render them all in
          // payload order.
          const verseHeadings = headings.filter(
            (h) => h.before_verse === verse.verse
          );
          return (
            <React.Fragment key={verse.verse}>
              {verseHeadings.map((h, index) => (
                <SectionHeadingComponent
                  key={index}
                  text={h.text}
                  // TOC clicks scroll to `section-heading-N`;
                  // only the first same-anchor heading may
                  // carry the id or it would be duplicated.
                  id={
                    index === 0
                      ? `section-heading-${h.before_verse}`
                      : undefined
                  }
                  onClick={() =>
                    void enterHeadingsOnlyMode(headings)
                  }
                />
              ))}
              <Verse
                scope="bible"
                book={activeBookId}
                chapter={activeChapter}
                verse={verse.verse}
                text={verse.text}
              />
            </React.Fragment>
          );
        })}
        <CopyrightNotice />
      </Box>
      </ScrollArea>
    </Box>
  );
};

const MemoizedPassageView = React.memo(PassageView);
export default MemoizedPassageView;
