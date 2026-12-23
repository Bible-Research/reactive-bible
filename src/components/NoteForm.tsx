import {
  ActionIcon,
  Affix,
  Badge,
  Box,
  Button,
  Checkbox,
  Collapse,
  FileButton,
  Group,
  Text,
  ThemeIcon,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconEye,
  IconEyeOff,
  IconLock,
  IconPhoto,
  IconRefresh,
  IconWorld,
} from "@tabler/icons-react";
import { showNotification } from "@mantine/notifications";
import { useEffect, useRef, useState } from "react";
import { NoteImage, Tag } from "../types";
import { commentImageName } from "../utils/commentTree";
import { toPlainText } from "../utils/tiptapContent";
import { captureHandledError } from "../utils/errorReporter";
import {
  useStagedImages,
  ALLOWED_IMAGE_TYPES,
  IMAGE_THUMB_STYLE,
} from "../hooks/useStagedImages";
import {
  RemoveImageButton,
  UnavailableThumb,
} from "./CommentImageGrid";
import RichTextEditor from "./RichTextEditor";
import { TagCombobox } from "./TagCombobox";
import { useAuthStore } from "../stores/authStore";
import { useTranslation } from 'react-i18next';

interface NoteFormProps {
  tags: Tag[];
  note?: {
    tagId: string;
    text: string;
    isPublic?: boolean;
    isPublished?: boolean;
  };
  /**
   * May resolve `false` to signal a rejected submit (failed
   * validation or save) — the content then stays eligible for
   * the unmount flush. Any other resolved value counts as
   * persisted. `isPublic` is the form's "Public note" checkbox.
   */
  onSubmit: (
    tagId: string,
    text: string,
    isPublic: boolean,
    isPublished?: boolean
  ) => void | Promise<unknown>;
  /**
   * Permits saves and submits with no note text — the caller
   * sets it when the note still links verse references, so
   * the form holds content even with an empty editor. Without
   * it an empty note is rejected as before.
   */
  allowEmptyText?: boolean;
  submitText: string;
  onTagDropdownOpen: () => void;
  onAutoSave?: (
    tagId: string,
    text: string,
    isPublic: boolean,
    isPublished?: boolean
  ) => Promise<unknown>;
  /**
   * Called after a save triggered by the unmount flush
   * resolves — the parent's own close handler already ran, so
   * this is its only chance to react (e.g. refetch stale UI).
   */
  onUnmountedSave?: () => void;
  /**
   * Reports every draft change so an outer draft store can
   * restore the autosaved note after the form remounts (the
   * modal unmounts it on close).
   */
  onDraftChange?: (
    tagId: string,
    text: string,
    isPublic: boolean,
    isPublished?: boolean
  ) => void;
  /** Images already attached to the note (edit mode). */
  existingImages?: NoteImage[];
  /**
   * True while the attached-image list is being fetched —
   * the count is unverifiable, so empty-note guards treat
   * the note as image-bearing and the attach cap stays shut
   * instead of briefly accepting overflow.
   */
  imagesLoading?: boolean;
  /** Delete an attached image (owner-gated by the parent). */
  onDeleteImage?: (imageId: string) => void | Promise<void>;
  /**
   * A rendered attached image failed to load — its signed
   * URL expired; the parent refetches fresh ones.
   */
  onImageError?: (src: string) => void;
  /**
   * Edit mode: validated files upload immediately against
   * the existing note instead of staging for the next save.
   */
  onAttachFiles?: (files: File[]) => void;
  /**
   * Create mode: reports the staged File[] after every
   * change so the editor draft can carry pending uploads
   * across remounts.
   */
  onFilesChange?: (files: File[]) => void;
  /** Re-staged files from a restored editor draft. */
  initialFiles?: File[];
  /**
   * Fill the modal body with the editing surface (mobile
   * fullscreen mode): the form becomes a flex column and the
   * editor's writing area stretches to occupy it.
   */
  fillHeight?: boolean;
  /**
   * Collapsible tray above the action bar (fillHeight mode):
   * the note's linked verses — a tap on the header expands a
   * scrollable panel, a second tap collapses it.
   */
  trayLabel?: string;
  trayCount?: number;
  trayContent?: React.ReactNode;
}

const AUTOSAVE_INTERVAL_MS = 5000;
const SAVED_FLASH_MS = 500;
// Scroll events right after the tag row toggles (its 180ms
// collapse transition) or after typing are layout/caret
// side effects, not user scrolling — see the scroll effect.
const TAG_ROW_SETTLE_MS = 400;
const TYPING_SETTLE_MS = 500;
// Mirrors the backend's IMAGE_MAX_PER_NOTE (comments cap
// lower, at 5).
const MAX_NOTE_IMAGES = 10;

// Marks `save` as the in-flight write until it settles. The
// tracked promise never rejects, so awaiting the lock stays safe
// even when the underlying save fails.
const trackInFlight = (
  ref: React.MutableRefObject<Promise<void> | null>,
  save: Promise<unknown>
) => {
  const tracked = save.then(
    () => undefined,
    () => undefined
  );
  ref.current = tracked;
  void tracked.finally(() => {
    if (ref.current === tracked) {
      ref.current = null;
    }
  });
  return save;
};

const NoteForm = ({
  tags,
  note,
  onSubmit,
  allowEmptyText = false,
  submitText,
  onTagDropdownOpen,
  onAutoSave,
  onUnmountedSave,
  onDraftChange,
  existingImages = [],
  imagesLoading = false,
  onDeleteImage,
  onImageError,
  onAttachFiles,
  onFilesChange,
  initialFiles,
  fillHeight = false,
  trayLabel,
  trayCount,
  trayContent,
}: NoteFormProps) => {
  const { t } = useTranslation();
  const [selectedTagId, setSelectedTagId] = useState(note?.tagId || "");
  const [noteText, setNoteText] = useState(note?.text || "");
  // "Public note" — seeded from `note.isPublic` (edit mode or a
  // resumed draft); otherwise follows the selected tag's
  // `public` flag until the user toggles it manually.
  const [isPublic, setIsPublic] = useState<boolean>(
    () =>
      note?.isPublic ??
      tags.find((tag) => tag.id === (note?.tagId ?? ""))?.public ??
      false
  );
  // Once the user toggles the box their choice wins over the
  // tag default. An explicit `note.isPublic` counts as already
  // touched — a tag switch in edit mode must NOT silently flip
  // an existing note's publicity. Reset when the draft re-seeds.
  const publicTouchedRef = useRef(note?.isPublic !== undefined);
  // "Published note" — same seeding/follow rules as isPublic.
  // Only users with can_publish see the box or emit a value;
  // others leave the flag undefined so the server inherits
  // the tag's `published` default.
  const canPublish = useAuthStore(
    (state) => state.user?.can_publish === true
  );
  const [isPublished, setIsPublished] = useState<boolean>(
    () =>
      note?.isPublished ??
      tags.find((tag) => tag.id === (note?.tagId ?? ""))
        ?.published ??
      false
  );
  const publishedTouchedRef = useRef(
    note?.isPublished !== undefined
  );
  const [autoSave, setAutoSave] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  // Mobile chrome state: the tag row collapses while the user
  // scrolls the document down and returns on scroll-up (or at
  // the top); the linked-verses tray opens on tap.
  const [tagRowHidden, setTagRowHidden] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const selectOpenRef = useRef(false);
  const latest = useRef({
    tagId: "",
    text: "",
    isPublic: false,
    isPublished: undefined as boolean | undefined,
    attachedCount: 0,
  });
  // Staged image attachments — create mode reports them so
  // the editor draft can upload them once the note exists;
  // edit mode hands validated files to `onAttachFiles`
  // instead.
  const {
    staged,
    fileError,
    addFiles,
    reportFiles,
    removeStaged,
    markStagedFailed,
  } = useStagedImages({
    maxImages: MAX_NOTE_IMAGES,
    existingCount: existingImages.length,
    parentNoun: 'note',
    initialFiles,
    onChange: onFilesChange,
  });
  const totalAttached = existingImages.length + staged.length;
  // Loading is "has images, can't verify": the empty-note
  // guards must not reject an image-only note, and the
  // attach affordance stays disabled on the unverified
  // count so a pick inside the load window can't overflow
  // the cap (the backend would reject it anyway).
  const attachCapReached =
    imagesLoading || totalAttached >= MAX_NOTE_IMAGES;
  const onAutoSaveRef = useRef(onAutoSave);
  const onUnmountedSaveRef = useRef(onUnmountedSave);
  const onDraftChangeRef = useRef(onDraftChange);
  const autoSaveRef = useRef(autoSave);
  const allowEmptyTextRef = useRef(allowEmptyText);
  // Shared save lock for autosave ticks and submit: overlapping
  // writes could POST two notes for one draft (or let stale text
  // win over a submit), so both paths must respect it.
  const inFlightRef = useRef<Promise<void> | null>(null);
  const flashTimeout = useRef<number | undefined>(undefined);

  useEffect(() => {
    latest.current = {
      tagId: selectedTagId,
      text: noteText,
      isPublic,
      isPublished: canPublish ? isPublished : undefined,
      // Attached + staged — an image-only note in edit
      // mode (all images already uploaded, none staged)
      // still counts as content. While the fetch is in
      // flight the count is unverifiable, so loading
      // counts as at least one image.
      attachedCount: imagesLoading
        ? Math.max(totalAttached, 1)
        : totalAttached,
    };
    onAutoSaveRef.current = onAutoSave;
    onUnmountedSaveRef.current = onUnmountedSave;
    onDraftChangeRef.current = onDraftChange;
    autoSaveRef.current = autoSave;
    allowEmptyTextRef.current = allowEmptyText;
  });
  // canPublish arrives after users/me resolves — a session
  // that gains it mid-edit must start forwarding the flag.
  const canPublishRef = useRef(canPublish);
  canPublishRef.current = canPublish;

  // Keep the outer draft store in sync — a reopened modal
  // restores `note` from it.
  useEffect(() => {
    onDraftChangeRef.current?.(
      selectedTagId,
      noteText,
      isPublic,
      canPublish ? isPublished : undefined
    );
  }, [selectedTagId, noteText, isPublic, isPublished, canPublish]);

  // Until the user touches the box it follows the selected
  // tag's publicity — and a public tag arriving via a late
  // getTags resolves updates it too.
  useEffect(() => {
    const selected = tags.find((tag) => tag.id === selectedTagId);
    if (!publicTouchedRef.current) {
      setIsPublic(selected?.public ?? false);
    }
    if (!publishedTouchedRef.current) {
      setIsPublished(selected?.published ?? false);
    }
  }, [selectedTagId, tags]);

  // Sync on the primitive fields, not the `note` object itself:
  // every call site passes a fresh inline object each render, so
  // keying on identity would wipe in-progress edits whenever the
  // parent re-renders (linked-notes fetches, verse picker, etc.).
  const noteTagId = note?.tagId;
  const noteTextProp = note?.text;
  const noteIsPublic = note?.isPublic;
  const noteIsPublished = note?.isPublished;
  useEffect(() => {
    if (noteTagId !== undefined && noteTextProp !== undefined) {
      setSelectedTagId(noteTagId);
      setNoteText(noteTextProp);
      // A re-seeded draft restores (or clears) the publicity
      // seed — an explicit flag counts as user-set so a later
      // tag switch keeps it.
      if (noteIsPublic !== undefined) {
        setIsPublic(noteIsPublic);
        publicTouchedRef.current = true;
      } else {
        publicTouchedRef.current = false;
      }
      if (noteIsPublished !== undefined) {
        setIsPublished(noteIsPublished);
        publishedTouchedRef.current = true;
      } else {
        publishedTouchedRef.current = false;
      }
    }
  }, [noteTagId, noteTextProp, noteIsPublic, noteIsPublished]);

  // The last content autosave persisted — ticks that would write
  // the same payload again are skipped.
  const lastSavedRef = useRef<{
    tagId: string;
    text: string;
    isPublic: boolean;
    isPublished: boolean | undefined;
  } | null>(null);
  // Set once a submit persisted the form: the hook deletes the
  // draft, so the unmount flush must not run — a late save
  // would recreate it with `savedNoteId: null` and POST a
  // duplicate of the just-submitted note.
  const submittedRef = useRef(false);

  // Unmount = the modal closed (Mantine unmounts content, and
  // parents drop the modal itself). Flush the unsaved tail so
  // a close inside the autosave window does not drop the last
  // seconds of typing.
  useEffect(
    () => () => {
      const save = onAutoSaveRef.current;
      if (!save || !autoSaveRef.current) return;
      const {
        tagId,
        text,
        isPublic,
        isPublished,
        attachedCount,
      } = latest.current;
      // A verse-linked note may flush with empty text, and a
      // note with only images (staged or already attached)
      // is content too; a truly empty note (no text, no
      // images, nothing linked) is skipped.
      if (!tagId) return;
      if (
        !allowEmptyTextRef.current &&
        !toPlainText(text).trim() &&
        attachedCount === 0
      ) {
        return;
      }
      // Chain behind an in-flight save — the draft's note id
      // only exists once its POST resolves.
      const chain = inFlightRef.current ?? Promise.resolve();
      void chain
        .then(() => {
          // Decide HERE, once the in-flight write settled —
          // not at unmount. A submit still in flight marks
          // lastSavedRef/submittedRef only when it resolves,
          // and that resolve also deletes the draft: flushing
          // anyway would POST the same text into a fresh
          // draft as a duplicate note.
          if (submittedRef.current) return undefined;
          const last = lastSavedRef.current;
          if (
            last &&
            last.tagId === tagId &&
            last.text === text &&
            last.isPublic === isPublic &&
            last.isPublished === isPublished
          ) {
            return undefined;
          }
          return save(tagId, text, isPublic, isPublished);
        })
        .then(() => onUnmountedSaveRef.current?.())
        .catch((error) => {
          console.error(error);
          captureHandledError(error, 'Note save (unmount)', {
            tagId,
          });
        });
    },
    []
  );

  useEffect(() => {
    if (!autoSave) return;
    const tick = () => {
      const save = onAutoSaveRef.current;
      if (!save || inFlightRef.current) return;
      const {
        tagId,
        text,
        isPublic,
        isPublished,
        attachedCount,
      } = latest.current;
      // Skip contentless notes AND empty tag — the latter
      // used to POST `tag: ''` every 5s, a stream of silent
      // 400s. Verse-linked and image-only notes (staged or
      // already attached) may save with empty text.
      if (!tagId) return;
      if (
        !allowEmptyTextRef.current &&
        !toPlainText(text).trim() &&
        attachedCount === 0
      ) {
        return;
      }
      const last = lastSavedRef.current;
      if (
        last &&
        last.tagId === tagId &&
        last.text === text &&
        last.isPublic === isPublic &&
        last.isPublished === isPublished
      ) {
        return;
      }
      trackInFlight(
        inFlightRef,
        save(tagId, text, isPublic, isPublished)
      )
        .then((result) => {
          // A resolved-false save was declined — the content
          // stays dirty so the next tick or the unmount
          // flush retries, and the saved check must not
          // flash for a write that never happened.
          if (result === false) return;
          lastSavedRef.current = {
            tagId,
            text,
            isPublic,
            isPublished,
          };
          setSavedFlash(true);
          flashTimeout.current = window.setTimeout(
            () => setSavedFlash(false),
            SAVED_FLASH_MS
          );
        })
        .catch((error) => {
          console.error(error);
          captureHandledError(error, 'Note autosave', { tagId });
        });
    };
    const interval = window.setInterval(tick, AUTOSAVE_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [autoSave]);

  useEffect(
    () => () => {
      if (flashTimeout.current) {
        window.clearTimeout(flashTimeout.current);
      }
    },
    []
  );

  // Scroll-direction show/hide for the tag row (fill mode):
  // scrolling the document down collapses it for more writing
  // room, scrolling up (or reaching the top) brings it back —
  // the Google Docs mobile pattern. Scroll events don't
  // bubble, so a capture-phase listener catches the editor's
  // internal ProseMirror scroller and the modal's own.
  //
  // Only scrolls the USER drives may toggle the row. Toggling
  // resizes the editor, which itself fires scroll events (the
  // browser clamps scrollTop / scrolls the caret back into
  // view); reacting to those flips the row straight back and
  // loops — the toolbar below it then jumps up and down by the
  // row's height. Scrolls caused by typing (Enter at the
  // bottom of the editor scrolls the caret into view) and by
  // the row's own collapse transition are therefore ignored.
  const quietUntilRef = useRef(0);
  useEffect(() => {
    quietUntilRef.current = Date.now() + TAG_ROW_SETTLE_MS;
  }, [tagRowHidden]);
  useEffect(() => {
    if (!fillHeight) return undefined;
    const form = formRef.current;
    const lastTops = new WeakMap<Element, number>();
    const onTyping = () => {
      quietUntilRef.current = Date.now() + TYPING_SETTLE_MS;
    };
    const onScroll = (event: Event) => {
      const el = event.target;
      if (!(el instanceof HTMLElement) || !form) return;
      // Ignore scrolls outside this form (other modals) and
      // inside static trays/areas that must not move chrome.
      if (!form.contains(el) && !el.contains(form)) return;
      if (el.closest("[data-note-form-static]")) return;
      // A scrolling tag dropdown must not hide its own anchor.
      if (selectOpenRef.current) return;
      const top = el.scrollTop;
      const last = lastTops.get(el) ?? top;
      lastTops.set(el, top);
      if (Date.now() < quietUntilRef.current) return;
      if (Math.abs(top - last) < 4) return; // jitter
      setTagRowHidden(top > 8 && top > last);
    };
    form?.addEventListener("beforeinput", onTyping, true);
    form?.addEventListener("input", onTyping, true);
    form?.addEventListener("keydown", onTyping, true);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      form?.removeEventListener("beforeinput", onTyping, true);
      form?.removeEventListener("input", onTyping, true);
      form?.removeEventListener("keydown", onTyping, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [fillHeight]);

  const handleSubmit = async (
    event: React.FormEvent<HTMLFormElement>
  ) => {
    event.preventDefault();
    // Guard empty submissions — the API would reject a
    // tagless note, and a note with neither text nor linked
    // verses carries nothing.
    if (!selectedTagId) {
      showNotification({
        title: t('notes.cannotSave'),
        message: t('notes.chooseTag'),
        color: 'red',
      });
      return;
    }
    if (
      !allowEmptyText &&
      !toPlainText(noteText).trim() &&
      totalAttached === 0 &&
      !imagesLoading
    ) {
      showNotification({
        title: t('notes.cannotSave'),
        message: t('notes.addTextOrImage'),
        color: 'red',
      });
      return;
    }
    // Wait for an in-flight autosave first: the parent then sees
    // the created note id and PATCHes instead of POSTing a
    // duplicate. Holding the lock while submitting also keeps an
    // interval tick from interleaving a write mid-submit.
    await inFlightRef.current;
    try {
      const result = await trackInFlight(
        inFlightRef,
        Promise.resolve(
          onSubmit(
            selectedTagId,
            noteText,
            isPublic,
            canPublishRef.current ? isPublished : undefined
          )
        )
      );
      // `false` signals a rejected submit — leave the content
      // eligible for the unmount flush. Anything else means the
      // content is persisted; mark it saved so the flush does
      // not rewrite it on close. submittedRef additionally
      // covers text typed after the submit click: the draft is
      // finished, so those edits must not spawn a second note.
      if (result !== false) {
        submittedRef.current = true;
        lastSavedRef.current = {
          tagId: selectedTagId,
          text: noteText,
          isPublic,
          isPublished: canPublishRef.current
            ? isPublished
            : undefined,
        };
        // Staged thumbs are NOT cleared here: a successful
        // submit closes the modal (the hook's unmount cleanup
        // revokes the object URLs), and clearing would also
        // report an empty File[] to a draft slot the editor
        // just deleted — recreating a ghost draft.
      }
    } catch (error) {
      console.error(error);
    }
  };

  const handleFileSelect = (files: File[]) => {
    if (onAttachFiles) {
      // Edit mode: the note already exists, so validated
      // files upload immediately instead of staging.
      const accepted = reportFiles(files);
      if (accepted.length > 0) onAttachFiles(accepted);
      return;
    }
    addFiles(files);
  };

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      style={
        fillHeight
          ? {
              display: 'flex',
              flexDirection: 'column',
              // flex:1 inside the flex-column modal body —
              // bounded by it, never pushing the modal's own
              // content into scroll (a scrolled modal content
              // slides the sticky toolbar under the sticky
              // header). On tiny screens the form scrolls
              // internally instead.
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
            }
          : undefined
      }
    >
      <Box
        data-tag-row-hidden={fillHeight ? tagRowHidden : undefined}
        sx={
          fillHeight
            ? {
                overflow: 'hidden',
                maxHeight: tagRowHidden ? 0 : 90,
                opacity: tagRowHidden ? 0 : 1,
                transition:
                  'max-height 180ms ease, opacity 180ms ease',
              }
            : undefined
        }
      >
        <TagCombobox
          label={t('notes.tag')}
          // Select by id — mapping by name silently picked the
          // first of two same-named tags.
          value={selectedTagId}
          onChange={setSelectedTagId}
          onDropdownOpen={() => {
            selectOpenRef.current = true;
            onTagDropdownOpen();
          }}
          onDropdownClose={() => {
            selectOpenRef.current = false;
          }}
          tags={tags}
        />
      </Box>
      <RichTextEditor
        variant="note"
        label={t('notes.note')}
        value={noteText}
        onChange={setNoteText}
        fillHeight={fillHeight}
      />
      {(existingImages.length > 0 || staged.length > 0) && (
        <Group spacing={6} mt={6} align="flex-start">
          {existingImages.map((img) => {
            const src = img.signed_url;
            const name = commentImageName(img);
            return (
              <Box
                key={img.id}
                style={{
                  position: 'relative',
                  display: 'inline-block',
                }}
              >
                {src ? (
                  <img
                    src={src}
                    alt={name}
                    onError={() => onImageError?.(src)}
                    style={IMAGE_THUMB_STYLE}
                  />
                ) : (
                  <UnavailableThumb
                    label={t('comments.imageUnavailable', { name })}
                  />
                )}
                {onDeleteImage && (
                  <RemoveImageButton
                    label={t('notes.removeImage', { name })}
                    offset={2}
                    onClick={() => onDeleteImage(img.id)}
                  />
                )}
              </Box>
            );
          })}
          {staged.map((s) => (
            <Box
              key={s.id}
              style={{
                position: 'relative',
                display: 'inline-block',
              }}
            >
              {s.failed ? (
                <UnavailableThumb
                  label={t('comments.imageUnavailable', { name: s.file.name })}
                />
              ) : (
                <img
                  src={s.url}
                  alt={s.file.name}
                  style={IMAGE_THUMB_STYLE}
                  onError={() => markStagedFailed(s.id)}
                />
              )}
              <RemoveImageButton
                label={t('notes.removeStagedImage', { name: s.file.name })}
                offset={2}
                onClick={() => removeStaged(s.id)}
              />
            </Box>
          ))}
        </Group>
      )}
      {fileError && (
        <Text size="xs" color="red" mt={4}>
          {fileError}
        </Text>
      )}
      {trayContent !== undefined && (
        <Box
          data-note-form-static
          sx={(theme) => ({
            borderTop: `1px solid ${
              theme.colorScheme === "dark"
                ? theme.colors.dark[4]
                : theme.colors.gray[3]
            }`,
          })}
        >
          <UnstyledButton
            w="100%"
            px="xs"
            py={6}
            title="toggle-note-tray"
            aria-expanded={trayOpen}
            onClick={() => setTrayOpen((open) => !open)}
          >
            <Group spacing={6} noWrap>
              {trayOpen ? (
                <IconChevronDown size={14} />
              ) : (
                <IconChevronRight size={14} />
              )}
              <Text size="xs" weight={600}>
                {trayLabel}
              </Text>
              {trayCount !== undefined && trayCount > 0 && (
                <Badge size="sm" variant="light" color="blue">
                  {trayCount}
                </Badge>
              )}
            </Group>
          </UnstyledButton>
          <Collapse in={trayOpen}>
            <Box
              mah="45vh"
              px="xs"
              pb="xs"
              sx={{ overflowY: "auto" }}
            >
              {trayContent}
            </Box>
          </Collapse>
        </Box>
      )}
      <Box
        data-testid="note-submit-bar"
        sx={(theme) => ({
          position: "sticky",
          bottom: 0,
          padding: theme.spacing.xs,
          zIndex: 1,
          backgroundColor:
            theme.colorScheme === "dark"
              ? theme.colors.dark[7]
              : theme.white,
          borderTop: `1px solid ${
            theme.colorScheme === "dark"
              ? theme.colors.dark[4]
              : theme.colors.gray[3]
          }`,
        })}
      >
        {fillHeight ? (
          // Mobile: one compact icon row — submit, attach,
          // autosave toggle, publicity toggle. touch-enabled
          // tooltips label each icon on tap or hold.
          <Group spacing="md" noWrap position="apart">
            <Tooltip
              label={submitText}
              position="top"
              events={{ hover: true, focus: true, touch: true }}
            >
              <ActionIcon
                type="submit"
                variant="filled"
                color="blue"
                size="lg"
                title={submitText}
                aria-label={submitText}
              >
                <IconCheck size={18} />
              </ActionIcon>
            </Tooltip>
            {(onAttachFiles || onFilesChange) && (
              <FileButton
                onChange={handleFileSelect}
                accept={ALLOWED_IMAGE_TYPES.join(',')}
                multiple
                disabled={attachCapReached}
                // Mantine v6 never clears the input's value, so
                // deleting a thumb and re-picking the SAME file
                // dispatches no `change` event — attach looks
                // dead. Clearing on click resets it before the
                // picker opens (safe with `multiple`).
                inputProps={{
                  onClick: (event) => {
                    event.currentTarget.value = '';
                  },
                }}
              >
                {(props) => (
                  <Tooltip
                    label={
                      totalAttached > 0
                        ? `${t('notes.attachImages')} ` +
                          `(${totalAttached}/${MAX_NOTE_IMAGES})`
                        : t('notes.attachImages')
                    }
                    position="top"
                    events={{
                      hover: true,
                      focus: true,
                      touch: true,
                    }}
                  >
                    <Box sx={{ position: "relative" }}>
                      <ActionIcon
                        {...props}
                        variant="subtle"
                        size="lg"
                        disabled={attachCapReached}
                        aria-label={t('notes.attachImages')}
                        title={t('notes.attachImages')}
                      >
                        <IconPhoto size={18} />
                      </ActionIcon>
                      {totalAttached > 0 && (
                        <Badge
                          size="xs"
                          variant="filled"
                          color="blue"
                          sx={{
                            position: "absolute",
                            top: -4,
                            right: -4,
                            pointerEvents: "none",
                          }}
                        >
                          {totalAttached}
                        </Badge>
                      )}
                    </Box>
                  </Tooltip>
                )}
              </FileButton>
            )}
            {onAutoSave && (
              <Tooltip
                label={
                  autoSave
                    ? t('notes.autoSaveOn')
                    : t('notes.autoSaveOff')
                }
                position="top"
                events={{
                  hover: true,
                  focus: true,
                  touch: true,
                }}
              >
                <ActionIcon
                  variant={autoSave ? "filled" : "subtle"}
                  color={autoSave ? "blue" : "gray"}
                  size="lg"
                  onClick={() => setAutoSave((v) => !v)}
                  aria-label={t('notes.autoSave')}
                  aria-pressed={autoSave}
                  title={t('notes.autoSave')}
                >
                  <IconRefresh size={18} />
                </ActionIcon>
              </Tooltip>
            )}
            <Tooltip
              label={
                isPublic
                  ? t('notes.anyoneWithLink')
                  : t('notes.privateOnlyYou')
              }
              position="top"
              events={{ hover: true, focus: true, touch: true }}
            >
              <ActionIcon
                variant={isPublic ? "filled" : "subtle"}
                color={isPublic ? "blue" : "gray"}
                size="lg"
                disabled={canPublish && isPublished}
                // Published implies public — the server forces
                // it, so the toggle locks while published is
                // on instead of allowing a state the API
                // would reject anyway. The lock only applies
                // to publishers, who can unpublish first: a
                // non-publisher (permission revoked) keeps it
                // usable since clearing public is the only way
                // left to take the note down — the server
                // clears published with it.
                onClick={() => {
                  publicTouchedRef.current = true;
                  setIsPublic((v) => !v);
                }}
                aria-label={t('notes.publicNote')}
                aria-pressed={isPublic}
                title={t('notes.publicNote')}
              >
                {isPublic ? (
                  <IconWorld size={18} />
                ) : (
                  <IconLock size={18} />
                )}
              </ActionIcon>
            </Tooltip>
            {canPublish && (
              <Tooltip
                label={t('notes.listedInExplore')}
                position="top"
                events={{ hover: true, focus: true, touch: true }}
              >
                <ActionIcon
                  variant={isPublished ? "filled" : "subtle"}
                  color={isPublished ? "blue" : "gray"}
                  size="lg"
                  onClick={() => {
                    publishedTouchedRef.current = true;
                    const next = !isPublished;
                    setIsPublished(next);
                    if (next && !isPublic) {
                      // Publishing implies public — keep the
                      // pair consistent in the same write.
                      publicTouchedRef.current = true;
                      setIsPublic(true);
                    }
                  }}
                  aria-label={t('notes.publishedNote')}
                  aria-pressed={isPublished}
                  title={t('notes.publishedNote')}
                >
                  {isPublished ? (
                    <IconEye size={18} />
                  ) : (
                    <IconEyeOff size={18} />
                  )}
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        ) : (
          <Group spacing="xs">
            <Button variant="transparent" type="submit" fullWidth>
              {submitText}
            </Button>
            {(onAttachFiles || onFilesChange) && (
              <FileButton
                onChange={handleFileSelect}
                accept={ALLOWED_IMAGE_TYPES.join(',')}
                multiple
                disabled={attachCapReached}
                // Mantine v6 never clears the input's value, so
                // deleting a thumb and re-picking the SAME file
                // dispatches no `change` event — attach looks
                // dead. Clearing on click resets it before the
                // picker opens (safe with `multiple`).
                inputProps={{
                  onClick: (event) => {
                    event.currentTarget.value = '';
                  },
                }}
              >
                {(props) => (
                  <Button
                    {...props}
                    variant="transparent"
                    leftIcon={<IconPhoto size={14} />}
                    disabled={attachCapReached}
                    aria-label={t('notes.attachImages')}
                  >
                    {totalAttached > 0
                      ? `${totalAttached}/${MAX_NOTE_IMAGES}`
                      : t('notes.images')}
                  </Button>
                )}
              </FileButton>
            )}
            {onAutoSave && (
              <Checkbox
                label={t('notes.autoSave')}
                checked={autoSave}
                onChange={(event) =>
                  setAutoSave(event.currentTarget.checked)
                }
              />
            )}
            <Tooltip
              label={t('notes.anyoneWithLink')}
              position="top"
            >
              <Checkbox
                label={t('notes.publicNote')}
                checked={isPublic}
                disabled={canPublish && isPublished}
                // Published implies public — the server forces
                // it, so the box shows checked and locked while
                // published is on instead of allowing a state
                // the API would reject anyway. Publishers can
                // unpublish first; non-publishers keep the box
                // usable — clearing public is their only way
                // to unlist, and the server drops published
                // with it.
                onChange={(event) => {
                  publicTouchedRef.current = true;
                  setIsPublic(event.currentTarget.checked);
                }}
              />
            </Tooltip>
            {canPublish && (
              <Tooltip
                label={t('notes.listedInExplore')}
                position="top"
              >
                <Checkbox
                  label={t('notes.publishedNote')}
                  checked={isPublished}
                  onChange={(event) => {
                    publishedTouchedRef.current = true;
                    const checked = event.currentTarget.checked;
                    setIsPublished(checked);
                    if (checked && !isPublic) {
                      // Publishing implies public — keep the
                      // pair consistent in the same write.
                      publicTouchedRef.current = true;
                      setIsPublic(true);
                    }
                  }}
                />
              </Tooltip>
            )}
          </Group>
        )}
      </Box>
      {savedFlash && (
        <Affix position={{ top: 20, right: 20 }}>
          <ThemeIcon color="green" variant="filled" radius="xl">
            <IconCheck size={16} />
          </ThemeIcon>
        </Affix>
      )}
    </form>
  );
};

export default NoteForm;
