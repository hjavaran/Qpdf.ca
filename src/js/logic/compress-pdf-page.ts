import { showAlert } from '../ui.js';
import { formatBytes } from '../utils/helpers.js';
import {
  initCompressUi,
  setCompressBusy,
  showCompressResult,
  compressedName,
} from '../qpdf/compress-ui.js';

// Qpdf.ca: progress is shown inline on the Compress button instead of a full-screen modal.
const showLoader = (message: string) => setCompressBusy(true, message);
const hideLoader = () => setCompressBusy(false);
import { deduplicateFileName } from '../utils/deduplicate-filename.js';
import { state } from '../state.js';
import { createIcons, icons } from 'lucide';
import { HyperError } from 'hyper-compress-wasm';
import type { HyperCompressOptions } from 'hyper-compress-wasm';
import type {
  CompressFileLock,
  CompressPasswordField,
  HyperOptionField,
  HyperOptionSection,
  CompressRunSettings,
  BwOutcome,
  QpdfCompressLevel,
  QpdfCompressRequest,
  QpdfCompressResult,
} from '@/types';
import {
  applyHyperPreset,
  compressPresetOptions,
  compressWithHyper,
  describeTargetProgress,
  hasPdfHeader,
  matchHyperPreset,
  resolveCompressLevel,
  setHyperOption,
  targetSizeToBytes,
  verifyHyperPassword,
} from '../utils/compress.js';

import { describeBwBatch, describeBwOutcome } from '../utils/bw-outcome.js';
import type { BwProgressEvent } from '../utils/compress-bw.js';

import { trText, onPageReady } from '../i18n/i18n.js';

/**
 * Engine compression, with Qpdf.ca's black-and-white step first when asked.
 * The black-and-white code (pdf.js page analysis, its worker) loads only
 * when needed.
 */
async function compressFile(
  pdf: ArrayBuffer,
  request: QpdfCompressRequest,
  onProgress: (event: BwProgressEvent) => void
): Promise<QpdfCompressResult> {
  if (!request.blackAndWhite) {
    return compressWithHyper(pdf, request, (progress) =>
      onProgress({ phase: 'target', progress })
    );
  }
  const { compressBlackAndWhite } = await import('../utils/compress-bw.js');
  return compressBlackAndWhite(pdf, request, onProgress);
}

/** True when black and white was applied to every page of every file. */
function allPagesBw(outcomes: (BwOutcome | undefined)[]): boolean {
  return (
    outcomes.length > 0 &&
    outcomes.every(
      (o) => o !== undefined && o.pages > 0 && o.converted === o.pages
    )
  );
}

/** Loader text for black-and-white progress, after an optional lead. */
function bwProgressText(event: BwProgressEvent, lead = ''): string {
  const text =
    event.phase === 'convert'
      ? trText('Converting page {{page}} of {{pages}} to black and white...', {
          page: event.page,
          pages: event.pages,
        })
      : event.phase === 'target'
        ? describeTargetProgress(event.progress)
        : trText('Compressing...');
  return lead ? `${lead} ${text}` : text;
}

type OptionChangeHandler = (
  key: keyof HyperCompressOptions,
  value: number | boolean | null
) => void;

const getLockMessages = () =>
  ({
    locked: {
      text: trText('Password protected'),
      color: 'text-gray-400',
      field: 'border-gray-600 focus:ring-indigo-500',
    },
    wrong: {
      text: trText('Wrong password'),
      color: 'text-red-400',
      field: 'border-red-500 focus:ring-red-500',
    },
    unlocked: {
      text: trText('Unlocked'),
      color: 'text-green-400',
      field: 'border-green-500 focus:ring-green-500',
    },
  }) as const;

const PASSWORD_INPUT_CLASS =
  'w-full bg-gray-800 border text-gray-200 placeholder:text-gray-500 rounded-lg pl-9 pr-10 py-2 text-sm focus:outline-none focus:ring-2 focus:border-transparent';

const getDpiChoices = () => [
  { value: 0, label: trText('None') },
  { value: 72, label: '72 DPI' },
  { value: 96, label: '96 DPI' },
  { value: 100, label: '100 DPI' },
  { value: 120, label: '120 DPI' },
  { value: 144, label: '144 DPI' },
  { value: 150, label: '150 DPI' },
  { value: 200, label: '200 DPI' },
  { value: 300, label: '300 DPI' },
];

const getOptionSections = (): HyperOptionSection[] => [
  {
    title: trText('Images'),
    open: true,
    fields: [
      {
        key: 'imageQuality',
        type: 'number',
        label: trText('Image quality'),
        min: 20,
        max: 100,
        help: trText(
          'JPEG quality for re-encoded images, 20 to 100. Lower means smaller files and more visible artifacts.'
        ),
      },
      {
        key: 'maxDpi',
        type: 'dpi',
        label: trText('Maximum resolution'),
        help: trText(
          'Images above this are resampled down. None leaves resolution alone.'
        ),
      },
      {
        key: 'forceDownsample',
        type: 'bool',
        label: trText('Always resample to that resolution'),
        help: trText(
          'Resamples even when an image is only slightly above the limit.'
        ),
      },
      {
        key: 'grayscale',
        type: 'bool',
        label: trText('Convert to grayscale'),
        help: trText('Reduces file size by removing color information.'),
      },
      {
        key: 'reduceColor',
        type: 'bool',
        label: trText('Reduce color complexity'),
        help: trText('Only where it does not change how the image looks.'),
      },
      {
        key: 'clipImages',
        type: 'bool',
        label: trText('Clip invisible parts of images'),
      },
      {
        key: 'removeAlternates',
        type: 'bool',
        label: trText('Remove alternate images'),
      },
      {
        key: 'flattenIcc',
        type: 'bool',
        label: trText('Simplify large color profiles'),
      },
      {
        key: 'preferJpx',
        type: 'bool',
        label: trText('Prefer JPEG 2000 for photos'),
        help: trText(
          'Tries JPEG 2000 against JPEG for each image and keeps the smaller one.'
        ),
      },
      {
        key: 'lossless',
        type: 'bool',
        label: trText('Lossless (no image re-encoding)'),
        help: trText(
          'Turns off quality, resolution and every other lossy image step.'
        ),
      },
    ],
  },
  {
    title: trText('Fonts'),
    fields: [
      {
        key: 'subsetFonts',
        type: 'bool',
        label: trText('Subset embedded fonts'),
        help: trText('Keeps only the characters the document uses.'),
      },
      {
        key: 'mergeFonts',
        type: 'bool',
        label: trText('Merge duplicate fonts'),
      },
      {
        key: 'removeStandardFonts',
        type: 'bool',
        label: trText('Unembed standard fonts'),
        help: trText(
          'PDF readers supply the 14 standard PDF fonts themselves.'
        ),
      },
      {
        key: 'unembedAliasedFonts',
        type: 'bool',
        label: trText('Unembed standard-font look-alikes'),
        help: trText(
          'Arial, Times New Roman and Courier New map to the built-in equivalents. Only applied when safe.'
        ),
      },
    ],
  },
  {
    title: trText('Content'),
    fields: [
      {
        key: 'removeAnnots',
        type: 'bool',
        label: trText('Flatten annotations'),
        help: trText(
          'Comments and markup become part of the page. Form fields and links keep working.'
        ),
      },
      {
        key: 'flattenForms',
        type: 'bool',
        label: trText('Flatten form fields'),
        help: trText('Form fields stop being fillable.'),
      },
      {
        key: 'flattenLinks',
        type: 'bool',
        label: trText('Flatten links'),
        help: trText('Links stop being clickable.'),
      },
    ],
  },
  {
    title: trText('Cleanup'),
    fields: [
      {
        key: 'removeThumbnails',
        type: 'bool',
        label: trText('Remove page thumbnails'),
      },
      {
        key: 'removeAppData',
        type: 'bool',
        label: trText('Remove application data'),
        help: trText('Private data that editing apps store inside the PDF.'),
      },
      {
        key: 'removeThreads',
        type: 'bool',
        label: trText('Remove article threads'),
      },
      {
        key: 'removeSpiderInfo',
        type: 'bool',
        label: trText('Remove web capture information'),
      },
      {
        key: 'removeStructTree',
        type: 'bool',
        label: trText('Remove document structure tree'),
        help: trText('Drops tagging, which screen readers rely on.'),
      },
      {
        key: 'removeOutputIntents',
        type: 'bool',
        label: trText('Remove output intents'),
      },
    ],
  },
  {
    title: trText('Rasterize'),
    fields: [
      {
        key: 'rasterizePages',
        type: 'bool',
        label: trText('Rasterize pages to images'),
        help: trText(
          'For image-only PDFs such as scans. Skipped when the document has selectable text, unless Override content protection is on.'
        ),
      },
      {
        key: 'rasterizeDpi',
        type: 'number',
        label: trText('Rasterize resolution (DPI)'),
        min: 36,
        max: 600,
      },
      {
        key: 'rasterizeQuality',
        type: 'number',
        label: trText('Rasterize quality'),
        min: 1,
        max: 100,
      },
    ],
  },
  {
    title: trText('Output'),
    fields: [
      {
        key: 'preserveConformance',
        type: 'bool',
        label: trText('Preserve PDF/A'),
        help: trText(
          'Keeps a PDF/A file conformant. Brotli and rasterizing are skipped while this is on.'
        ),
      },
      {
        key: 'brotli',
        type: 'bool',
        label: trText('Brotli compression (PDF 2.0)'),
        help: trText(
          'Smaller files, but only readers with Brotli support can open them, such as Firefox, MuPDF 1.26+ and Ghostscript 10.06+.'
        ),
      },
    ],
  },
];

function buildOptionField(
  field: HyperOptionField,
  onChange: OptionChangeHandler
): { element: HTMLElement; sync: (options: HyperCompressOptions) => void } {
  const id = `hyper-opt-${field.key}`;
  const wrapper = document.createElement('div');
  let help: HTMLParagraphElement | null = null;
  if (field.help) {
    help = document.createElement('p');
    help.className = 'text-xs text-gray-500 mt-0.5';
    help.textContent = field.help;
  }

  if (field.type === 'bool') {
    const label = document.createElement('label');
    label.className = 'flex items-start gap-2 cursor-pointer';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.className = 'w-4 h-4 mt-0.5 rounded flex-shrink-0';
    input.addEventListener('change', () => onChange(field.key, input.checked));
    const text = document.createElement('span');
    const title = document.createElement('span');
    title.className = 'block text-sm text-gray-300';
    title.textContent = field.label;
    text.append(title);
    if (help) text.append(help);
    label.append(input, text);
    wrapper.append(label);
    return {
      element: wrapper,
      sync: (options) => {
        input.checked = Boolean(options[field.key]);
      },
    };
  }

  const label = document.createElement('label');
  label.htmlFor = id;
  label.className = 'block mb-1 text-xs font-medium text-gray-400';
  label.textContent = field.label;
  wrapper.append(label);
  const controlClass =
    'w-full bg-gray-700 border border-gray-600 text-white rounded-lg p-2 text-sm';

  if (field.type === 'dpi') {
    const select = document.createElement('select');
    select.id = id;
    select.className = controlClass;
    for (const choice of getDpiChoices()) {
      const option = document.createElement('option');
      option.value = String(choice.value);
      option.textContent = choice.label;
      select.append(option);
    }
    select.addEventListener('change', () =>
      onChange(field.key, Number(select.value))
    );
    wrapper.append(select);
    if (help) wrapper.append(help);
    return {
      element: wrapper,
      sync: (options) => {
        select.value = String(options[field.key]);
      },
    };
  }

  const input = document.createElement('input');
  input.type = 'number';
  input.id = id;
  input.min = String(field.min);
  input.max = String(field.max);
  input.step = '1';
  input.className = controlClass;
  input.addEventListener('change', () => {
    const value = Number(input.value);
    if (input.value.trim() === '' || !Number.isFinite(value)) {
      onChange(field.key, null);
      return;
    }
    onChange(
      field.key,
      Math.min(field.max, Math.max(field.min, Math.round(value)))
    );
  });
  wrapper.append(input);
  if (help) wrapper.append(help);
  return {
    element: wrapper,
    sync: (options) => {
      input.value = String(options[field.key]);
    },
  };
}

function renderHyperOptions(
  root: HTMLElement,
  onChange: OptionChangeHandler
): (options: HyperCompressOptions) => void {
  const syncs: ((options: HyperCompressOptions) => void)[] = [];
  for (const section of getOptionSections()) {
    const details = document.createElement('details');
    details.className = 'group rounded-lg border border-gray-700';
    details.open = Boolean(section.open);
    const summary = document.createElement('summary');
    summary.className =
      'flex items-center justify-between cursor-pointer select-none list-none px-3 py-2 text-sm font-medium text-gray-200 [&::-webkit-details-marker]:hidden';
    summary.textContent = section.title;
    const chevron = document.createElement('i');
    chevron.setAttribute('data-lucide', 'chevron-down');
    chevron.className =
      'w-4 h-4 text-gray-400 transition-transform group-open:rotate-180';
    summary.append(chevron);
    const body = document.createElement('div');
    body.className = 'space-y-3 px-3 pb-3';
    for (const field of section.fields) {
      const { element, sync } = buildOptionField(field, onChange);
      body.append(element);
      syncs.push(sync);
    }
    details.append(summary, body);
    root.append(details);
  }
  return (options) => {
    for (const sync of syncs) sync(options);
  };
}

function describeCompressResult(
  result: QpdfCompressResult,
  options: HyperCompressOptions,
  targetBytes: number | undefined
): { title: string; message: string; notes: string; type: string } {
  const saved = result.originalSize - result.compressedSize;
  const parts: string[] = [];
  if (saved > 0) {
    const percent = ((saved / result.originalSize) * 100).toFixed(1);
    parts.push(
      trText(
        'File size reduced from {{originalSize}} to {{compressedSize}} (Saved {{percent}}%).',
        {
          originalSize: formatBytes(result.originalSize),
          compressedSize: formatBytes(result.compressedSize),
          percent,
        }
      )
    );
  } else {
    parts.push(
      trText(
        'Could not reduce file size further. Original: {{originalSize}}, New: {{compressedSize}}.',
        {
          originalSize: formatBytes(result.originalSize),
          compressedSize: formatBytes(result.compressedSize),
        }
      )
    );
  }

  const preservingPdfa = options.preserveConformance && result.pdfa !== null;
  if (targetBytes !== undefined) {
    if (result.metTarget) {
      parts.push(
        trText('It fits the {{targetBytes}} target.', {
          targetBytes: formatBytes(targetBytes),
        })
      );
    } else if (preservingPdfa) {
      parts.push(
        trText(
          'It is still above the {{targetBytes}} target because Preserve PDF/A limits how far it can be compressed.',
          { targetBytes: formatBytes(targetBytes) }
        )
      );
    } else {
      parts.push(
        `It is still above the ${formatBytes(targetBytes)} target. This is the smallest these settings allow; for image-only scans, turn on Rasterize pages under Custom Settings.`
      );
    }
  }

  if (result.signaturesRemoved) {
    parts.push(
      trText(
        'Its digital signatures were removed so it could be compressed. Sign it again if needed.'
      )
    );
  }

  if (result.restrictionsRemoved) {
    parts.push(
      trText(
        'Its permission restrictions (such as no printing or no copying) were removed so it could be compressed.'
      )
    );
  }

  if (result.pdfaOutcome === 'claim-withdrawn') {
    parts.push(
      trText(
        'It no longer claims PDF/A conformance. Turn on Preserve PDF/A under Custom Settings to keep it.'
      )
    );
  } else if (preservingPdfa && (options.brotli || options.rasterizePages)) {
    parts.push(trText('Brotli and rasterizing were skipped to keep it PDF/A.'));
  }

  if (saved <= 0) {
    return {
      title: trText('Compression Finished'),
      message: parts.join(' '),
      notes: parts.slice(1).join(' '),
      type: 'warning',
    };
  }
  if (result.metTarget === false) {
    return {
      title: trText('Target Not Reached'),
      message: parts.join(' '),
      notes: parts.slice(1).join(' '),
      type: 'warning',
    };
  }
  return {
    title: trText('Compression Complete'),
    message: parts.join(' '),
    notes: parts.slice(1).join(' '),
    type: 'success',
  };
}

function describeCompressionError(err: unknown, hadPassword: boolean): string {
  if (err instanceof HyperError && err.code === 'decrypt_failed') {
    return hadPassword ? 'wrong password' : 'password protected';
  }
  return err instanceof Error ? err.message : String(err);
}

function createPasswordField(
  label: string,
  value: string,
  onInput: (value: string) => void
): CompressPasswordField {
  const root = document.createElement('div');
  root.className = 'relative w-full sm:max-w-sm';

  const lockIcon = createIcon(
    'lock',
    'pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400'
  );
  const unlockIcon = createIcon(
    'lock-open',
    'pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-green-400 hidden'
  );

  const input = document.createElement('input');
  input.type = 'password';
  input.placeholder = trText('Enter password');
  input.autocomplete = 'off';
  input.value = value;
  input.setAttribute('aria-label', label);
  input.className = `${PASSWORD_INPUT_CLASS} ${getLockMessages().locked.field}`;
  input.addEventListener('input', () => onInput(input.value));

  const showIcon = createIcon('eye', '');
  const hideIcon = createIcon('eye-slash', 'hidden');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className =
    'absolute inset-y-0 right-0 flex items-center px-3 text-gray-400 hover:text-gray-200';
  toggle.setAttribute('aria-label', trText('Show password'));
  toggle.append(showIcon, hideIcon);
  toggle.addEventListener('click', () => {
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    toggle.setAttribute(
      'aria-label',
      reveal ? trText('Hide password') : trText('Show password')
    );
    showIcon.classList.toggle('hidden', reveal);
    hideIcon.classList.toggle('hidden', !reveal);
  });

  root.append(lockIcon, unlockIcon, input, toggle);

  const status = document.createElement('p');
  status.className = 'text-xs mt-1 text-gray-400';
  status.setAttribute('aria-live', 'polite');
  return { root, input, status, lockIcon, unlockIcon };
}

function createIcon(name: string, className: string): HTMLElement {
  const icon = document.createElement('i');
  icon.className = `ph ph-${name} text-base ${className}`;
  return icon;
}

onPageReady(() => {
  initCompressUi();
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  const dropZone = document.getElementById('drop-zone');
  const compressOptions = document.getElementById('compress-options');
  const addMoreBtn = document.getElementById('add-more-btn');
  const clearFilesBtn = document.getElementById('clear-files-btn');
  const processBtn = document.getElementById('process-btn');
  const backBtn = document.getElementById('back-to-tools');
  const levelSelect = document.getElementById(
    'compression-level'
  ) as HTMLSelectElement;
  const targetSizeInput = document.getElementById(
    'target-size'
  ) as HTMLInputElement;
  const targetSizeUnit = document.getElementById(
    'target-size-unit'
  ) as HTMLSelectElement;
  const overrideInput = document.getElementById(
    'override-protection'
  ) as HTMLInputElement;
  const bwInput = document.getElementById('bw-scan') as HTMLInputElement | null;
  const bwHint = document.getElementById('bw-scan-hint');
  const toggleCustomSettings = document.getElementById(
    'toggle-custom-settings'
  );
  const customSettingsPanel = document.getElementById('custom-settings-panel');
  const customSettingsChevron = document.getElementById(
    'custom-settings-chevron'
  );
  const hyperOptionsRoot = document.getElementById('hyper-options');

  const defaultTargetUnit =
    targetSizeUnit?.dataset.defaultUnit === 'kb' ? 'kb' : 'mb';
  let options: HyperCompressOptions = compressPresetOptions('medium');

  if (backBtn) {
    backBtn.addEventListener('click', () => {
      window.location.href = import.meta.env.BASE_URL;
    });
  }

  const setCustomSettingsOpen = (open: boolean) => {
    if (!customSettingsPanel || !customSettingsChevron) return;
    customSettingsPanel.classList.toggle('hidden', !open);
    customSettingsChevron.style.transform = open
      ? 'rotate(180deg)'
      : 'rotate(0deg)';
  };

  const syncLevel = () => {
    if (levelSelect) {
      levelSelect.value = matchHyperPreset(options) ?? 'custom';
      levelSelect.dispatchEvent(new Event('qp-sync'));
    }
  };

  const syncOptionControls: (options: HyperCompressOptions) => void =
    hyperOptionsRoot
      ? renderHyperOptions(hyperOptionsRoot, (key, value) => {
          if (value !== null) {
            options = setHyperOption(options, key, value);
          }
          syncOptionControls(options);
          syncLevel();
        })
      : () => {};

  levelSelect?.addEventListener('change', () => {
    // Custom opens its settings; any other level closes them (short page).
    if (levelSelect.value === 'custom') {
      setCustomSettingsOpen(true);
      return;
    }
    setCustomSettingsOpen(false);
    options = applyHyperPreset(
      resolveCompressLevel(levelSelect.value),
      options
    );
    syncOptionControls(options);
  });

  overrideInput?.addEventListener('change', () => {
    options = {
      ...options,
      rasterizeText: overrideInput.checked,
      removeSignatures: overrideInput.checked,
    };
  });

  // Toggle custom settings panel
  toggleCustomSettings?.addEventListener('click', () => {
    setCustomSettingsOpen(
      customSettingsPanel?.classList.contains('hidden') ?? false
    );
  });

  const applyDefaults = () => {
    options = compressPresetOptions('medium');
    if (overrideInput) overrideInput.checked = false;
    if (bwInput) bwInput.checked = false;
    if (targetSizeInput) targetSizeInput.value = targetSizeInput.defaultValue;
    if (targetSizeUnit) targetSizeUnit.value = defaultTargetUnit;
    setCustomSettingsOpen(false);
    syncOptionControls(options);
    syncLevel();
  };

  const fileLocks = new Map<File, CompressFileLock>();
  const lockViews = new Map<File, CompressPasswordField>();
  let sharedView: CompressPasswordField | null = null;
  let sharedPassword = '';
  let sharedAttempt = 0;
  let sharedMissed = false;

  const isProtected = (
    lock: CompressFileLock | undefined
  ): lock is CompressFileLock =>
    lock !== undefined && lock.status !== 'checking' && lock.status !== 'open';

  const protectedFiles = () =>
    state.files.filter((file) => isProtected(fileLocks.get(file)));

  const tryPassword = async (
    file: File,
    password: string
  ): Promise<boolean | null> => {
    try {
      return await verifyHyperPassword(await file.arrayBuffer(), password);
    } catch (err) {
      console.error('[CompressPDF] Password check failed:', err);
      return null;
    }
  };

  const paintShared = () => {
    if (!sharedView) return;
    const files = protectedFiles();
    const unlocked = files.filter(
      (file) => fileLocks.get(file)?.status === 'unlocked'
    ).length;
    if (sharedMissed && unlocked < files.length) {
      sharedView.status.textContent = trText(
        'That password did not open any of the remaining files.'
      );
      sharedView.status.className = 'text-xs mt-1 text-red-400';
      return;
    }
    sharedView.status.textContent = trText(
      'Unlocked {{unlocked}} of {{length}} files.',
      { unlocked, length: files.length }
    );
    sharedView.status.className = `text-xs mt-1 ${unlocked === files.length ? 'text-green-400' : 'text-gray-400'}`;
  };

  const paintLock = (file: File) => {
    const lock = fileLocks.get(file);
    const view = lockViews.get(file);
    if (lock && view && lock.status !== 'checking' && lock.status !== 'open') {
      const { text, color, field } = getLockMessages()[lock.status];
      if (view.input.value !== lock.password) view.input.value = lock.password;
      view.status.textContent = text;
      view.status.className = `truncate ${color}`;
      view.input.className = `${PASSWORD_INPUT_CLASS} ${field}`;
      view.lockIcon.classList.toggle('hidden', lock.status === 'unlocked');
      view.unlockIcon.classList.toggle('hidden', lock.status !== 'unlocked');
    }
    paintShared();
  };

  const checkCardPassword = (file: File, lock: CompressFileLock) => {
    const attempt = ++lock.attempt;
    lock.status = 'locked';
    paintLock(file);
    if (!lock.password) return;
    window.setTimeout(async () => {
      if (lock.attempt !== attempt) return;
      const valid = await tryPassword(file, lock.password);
      if (lock.attempt !== attempt || valid === null) return;
      lock.status = valid ? 'unlocked' : 'wrong';
      paintLock(file);
    }, 400);
  };

  const applySharedPassword = (password: string) => {
    const attempt = ++sharedAttempt;
    sharedPassword = password;
    sharedMissed = false;
    paintShared();
    if (!password) return;
    window.setTimeout(async () => {
      if (attempt !== sharedAttempt) return;
      let matched = 0;
      for (const file of protectedFiles()) {
        const lock = fileLocks.get(file);
        if (!lock || lock.status === 'unlocked') continue;
        const before = lock.attempt;
        const valid = await tryPassword(file, password);
        if (attempt !== sharedAttempt) return;
        if (!valid || lock.attempt !== before) continue;
        lock.attempt++;
        lock.password = password;
        lock.status = 'unlocked';
        matched++;
        paintLock(file);
      }
      sharedMissed = matched === 0;
      paintShared();
    }, 400);
  };

  // "This looks like a scanned document" next to the black-and-white
  // option. Checked once per file in the background (never blocks
  // compressing); a check for a file that was removed, or overtaken by a
  // compression run, stops early and its answer is ignored.
  const scanChecks = new Map<File, Promise<boolean | null>>();
  const scanAnswers = new Map<File, boolean>();
  let scanQueue: Promise<unknown> = Promise.resolve();
  const paintBwHint = () => {
    if (!bwHint) return;
    const show =
      !bwInput?.checked && state.files.some((file) => scanAnswers.get(file));
    bwHint.hidden = !show;
  };
  const checkForScans = () => {
    for (const file of [...scanChecks.keys()]) {
      if (!state.files.includes(file)) {
        scanChecks.delete(file);
        scanAnswers.delete(file);
      }
    }
    for (const file of state.files) {
      if (scanChecks.has(file) || fileLocks.get(file)?.status !== 'open') {
        continue;
      }
      const cancelled = () => !state.files.includes(file) || running;
      const check = (scanQueue = scanQueue.then(async () => {
        if (cancelled()) return null;
        try {
          const { detectScannedPdf } = await import('../utils/compress-bw.js');
          const scan = await detectScannedPdf(
            await file.arrayBuffer(),
            cancelled
          );
          return cancelled() ? null : scan;
        } catch {
          return null;
        }
      })) as Promise<boolean | null>;
      scanChecks.set(file, check);
      void check.then((scan) => {
        if (scanChecks.get(file) !== check) return;
        // Cancelled: forget it, so the file is checked again later.
        if (scan === null) scanChecks.delete(file);
        else scanAnswers.set(file, scan);
        paintBwHint();
      });
    }
    paintBwHint();
  };
  bwInput?.addEventListener('change', paintBwHint);

  const updateUI = async () => {
    if (!compressOptions) return;

    if (state.files.length > 0) {
      const fileDisplayArea = document.getElementById('file-display-area');
      if (fileDisplayArea) {
        const focusedFile = [...lockViews].find(
          ([, view]) => view.input === document.activeElement
        )?.[0];
        const sharedFocused = sharedView?.input === document.activeElement;
        lockViews.clear();
        sharedView = null;
        fileDisplayArea.replaceChildren();

        if (protectedFiles().length > 1) {
          const sharedDiv = document.createElement('div');
          sharedDiv.className = 'bg-gray-700 p-3 rounded-lg text-sm';
          const sharedLabel = document.createElement('div');
          sharedLabel.className = 'font-medium text-gray-200 text-sm';
          sharedLabel.textContent = trText('Password for all locked files');
          sharedView = createPasswordField(
            trText('Password for all locked files'),
            sharedPassword,
            applySharedPassword
          );
          sharedView.root.classList.add('mt-2');
          sharedDiv.append(sharedLabel, sharedView.root, sharedView.status);
          fileDisplayArea.appendChild(sharedDiv);
        }

        for (const file of state.files) {
          const lock = fileLocks.get(file);
          const locked = isProtected(lock);
          const fileDiv = document.createElement('div');
          fileDiv.className = 'bg-gray-700 p-3 rounded-lg text-sm qp-file-card';

          const headerRow = document.createElement('div');
          headerRow.className = 'flex items-center justify-between gap-3';

          const infoContainer = document.createElement('div');
          infoContainer.className = 'flex flex-col flex-1 min-w-0';

          const nameSpan = document.createElement('div');
          nameSpan.className =
            'truncate font-medium text-gray-200 text-sm mb-1';
          nameSpan.textContent = file.name;

          const metaSpan = document.createElement('div');
          metaSpan.className = 'text-xs text-gray-400';
          metaSpan.textContent = formatBytes(file.size);

          infoContainer.append(nameSpan, metaSpan);
          // PDF document icon so it is obvious a file was added.
          const fileIcon = document.createElement('span');
          fileIcon.className = 'qp-file-ico';
          fileIcon.setAttribute('aria-hidden', 'true');
          fileIcon.append(createIcon('file-pdf', ''));
          headerRow.append(fileIcon, infoContainer);
          fileDiv.append(headerRow);

          if (locked) {
            const view = createPasswordField(
              trText('Password for {{name}}', { name: file.name }),
              lock.password,
              (value) => {
                lock.password = value;
                checkCardPassword(file, lock);
              }
            );
            lockViews.set(file, view);
            view.root.classList.add('mt-3');
            const sizeSpan = document.createElement('span');
            sizeSpan.className = 'flex-shrink-0 whitespace-nowrap';
            sizeSpan.textContent = trText('{{size}} ·', {
              size: formatBytes(file.size),
            });
            metaSpan.className = 'flex gap-1 min-w-0 text-xs text-gray-400';
            metaSpan.replaceChildren(sizeSpan, view.status);
            fileDiv.append(view.root);
          }

          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className =
            'ml-4 text-red-400 hover:text-red-300 flex-shrink-0';
          removeBtn.setAttribute(
            'aria-label',
            trText('Remove {{name}}', { name: file.name })
          );
          removeBtn.append(createIcon('trash', ''));
          removeBtn.onclick = () => {
            state.files = state.files.filter((f) => f !== file);
            fileLocks.delete(file);
            updateUI();
          };

          headerRow.append(removeBtn);
          fileDisplayArea.appendChild(fileDiv);
        }

        for (const file of lockViews.keys()) paintLock(file);
        paintShared();
        if (focusedFile) lockViews.get(focusedFile)?.input.focus();
        if (sharedFocused) sharedView?.input.focus();
      }
      compressOptions.classList.remove('hidden');
      checkForScans();
    } else {
      compressOptions.classList.add('hidden');
      checkForScans();
      // Clear file display area
      const fileDisplayArea = document.getElementById('file-display-area');
      if (fileDisplayArea) fileDisplayArea.replaceChildren();
    }
  };

  // The last run's files and settings, kept (with the files' password state in
  // fileLocks) until "Compress another file" so the result view can re-run
  // them at another level.
  let lastRun: CompressRunSettings | null = null;

  const resetState = () => {
    lastRun = null;
    state.files = [];
    state.pdfDoc = null;
    fileLocks.clear();
    sharedPassword = '';
    sharedAttempt++;
    sharedMissed = false;
    // Let the same file be chosen again after "Compress another file".
    if (fileInput) fileInput.value = '';
    applyDefaults();
    updateUI();
  };

  const showResult = (
    run: CompressRunSettings,
    view: Omit<Parameters<typeof showCompressResult>[0], 'level' | 'onLevel'>,
    ladder = true
  ) => {
    lastRun = run;
    showCompressResult(
      {
        ...view,
        level: matchHyperPreset(run.options),
        // Every level gives the same result when all pages became black and
        // white, so "Make it smaller / sharper" would change nothing.
        onLevel: ladder
          ? (level) => rerun(resolveCompressLevel(level))
          : undefined,
      },
      () => resetState()
    );
  };

  const compressSingle = async (run: CompressRunSettings) => {
    const [file] = run.files;
    const { options: runOptions, targetBytes } = run;
    const lock = fileLocks.get(file);
    const password = isProtected(lock) ? lock.password : '';
    showLoader(
      targetBytes === undefined
        ? 'Compressing...'
        : trText('Compressing to {{size}}...', {
            size: formatBytes(targetBytes),
          })
    );
    const result = await compressFile(
      await file.arrayBuffer(),
      {
        options: runOptions,
        targetSizeBytes: targetBytes,
        password,
        removeRestrictions: run.removeRestrictions,
        blackAndWhite: run.blackAndWhite,
      },
      (event) => showLoader(bwProgressText(event))
    );
    hideLoader();

    if (result.signed) {
      showAlert(
        'Signed PDF Not Changed',
        trText(
          '{{name}} is digitally signed, so it was left as it is. Compressing it would break the signature. To compress it anyway, turn on Override content protection under Custom Settings; its signatures will be removed.',
          { name: file.name }
        ),
        'warning',
        () => resetState()
      );
      return;
    }

    if (result.restricted) {
      showAlert(
        'Restricted PDF Not Changed',
        trText(
          '{{name}} has permission restrictions (for example on printing or copying). Compressing it would remove them, so it was left as it is. To compress it anyway, turn on Override content protection under Custom Settings; its restrictions will be removed.',
          { name: file.name }
        ),
        'warning',
        () => resetState()
      );
      return;
    }

    const { title, notes } = describeCompressResult(
      result,
      runOptions,
      targetBytes
    );
    const unlockedNote = password
      ? trText(
          'It was password protected, so the compressed copy has no password. Use Protect PDF to add one again.'
        )
      : '';
    showResult(
      run,
      {
        title,
        notes: [describeBwOutcome(result.blackAndWhite), notes, unlockedNote]
          .filter(Boolean)
          .join(' '),
        originalSize: result.originalSize,
        compressedSize: result.compressedSize,
        blob: new Blob([new Uint8Array(result.data)], {
          type: 'application/pdf',
        }),
        filename: compressedName(file.name),
      },
      !allPagesBw([result.blackAndWhite])
    );
  };

  const compressBatch = async (run: CompressRunSettings) => {
    const { files, options: runOptions, targetBytes } = run;
    showLoader('Compressing multiple PDFs...');
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    let totalOriginalSize = 0;
    let totalCompressedSize = 0;
    let compressedCount = 0;
    let signedCount = 0;
    let signaturesRemovedCount = 0;
    let restrictedCount = 0;
    let restrictionsRemovedCount = 0;
    let missedTargetCount = 0;
    let withdrawnPdfaCount = 0;
    let unlockedCount = 0;
    const bwOutcomes: BwOutcome[] = [];
    const failures: string[] = [];
    const zipNames = new Set<string>();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      showLoader(
        trText('Compressing {{n}}/{{length}}: {{name}}...', {
          n: i + 1,
          length: files.length,
          name: file.name,
        })
      );
      const lock = fileLocks.get(file);
      const password = isProtected(lock) ? lock.password : '';
      const lead = trText('{{n}}/{{length}}: {{name}}:', {
        n: i + 1,
        length: files.length,
        name: file.name,
      });
      try {
        const result = await compressFile(
          await file.arrayBuffer(),
          {
            options: runOptions,
            targetSizeBytes: targetBytes,
            password,
            removeRestrictions: run.removeRestrictions,
            blackAndWhite: run.blackAndWhite,
          },
          (event) => showLoader(bwProgressText(event, lead))
        );
        if (result.blackAndWhite && !result.signed && !result.restricted) {
          bwOutcomes.push(result.blackAndWhite);
        }
        if (password) unlockedCount++;
        if (result.signed) signedCount++;
        if (result.signaturesRemoved) signaturesRemovedCount++;
        if (result.restricted) restrictedCount++;
        if (result.restrictionsRemoved) restrictionsRemovedCount++;
        if (result.metTarget === false) missedTargetCount++;
        if (result.pdfaOutcome === 'claim-withdrawn') withdrawnPdfaCount++;
        zip.file(
          deduplicateFileName(compressedName(file.name), zipNames),
          result.data
        );
        totalOriginalSize += file.size;
        totalCompressedSize += result.data.length;
        compressedCount++;
      } catch (err) {
        console.error('[CompressPDF] Error:', err);
        failures.push(
          `${file.name} (${describeCompressionError(err, password !== '')})`
        );
      }
    }

    if (compressedCount === 0) {
      hideLoader();
      showAlert(
        'Error',
        trText('None of the files could be compressed: {{join}}.', {
          join: failures.join(', '),
        })
      );
      return;
    }

    showLoader('Creating ZIP...');
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    hideLoader();

    const totalSavings = totalOriginalSize - totalCompressedSize;
    const parts = [
      totalSavings > 0
        ? trText(
            'Compressed {{compressedCount}} PDF(s). Total size reduced from {{totalOriginalSize}} to {{totalCompressedSize}} (Saved {{value}}%).',
            {
              compressedCount,
              totalOriginalSize: formatBytes(totalOriginalSize),
              totalCompressedSize: formatBytes(totalCompressedSize),
              value: ((totalSavings / totalOriginalSize) * 100).toFixed(1),
            }
          )
        : trText(
            'Compressed {{compressedCount}} PDF(s). Total size: {{totalCompressedSize}}.',
            {
              compressedCount,
              totalCompressedSize: formatBytes(totalCompressedSize),
            }
          ),
    ];
    if (signedCount > 0) {
      parts.push(
        `${signedCount} digitally signed PDF(s) were left as they are to keep their signatures valid. Turn on Override content protection under Custom Settings to compress them anyway.`
      );
    }
    if (signaturesRemovedCount > 0) {
      parts.push(
        `${signaturesRemovedCount} had their digital signatures removed so they could be compressed.`
      );
    }
    if (restrictedCount > 0) {
      parts.push(
        trText(
          '{{restrictedCount}} PDF(s) with permission restrictions (for example on printing or copying) were left as they are, because compressing would remove the restrictions. Turn on Override content protection under Custom Settings to compress them anyway; their restrictions will be removed.',
          { restrictedCount }
        )
      );
    }
    if (restrictionsRemovedCount > 0) {
      parts.push(
        trText(
          '{{restrictionsRemovedCount}} had their permission restrictions removed so they could be compressed.',
          { restrictionsRemovedCount }
        )
      );
    }
    if (unlockedCount > 0) {
      parts.push(
        `${unlockedCount} password-protected PDF(s) were unlocked, so their compressed copies have no password. Use Protect PDF to add one again.`
      );
    }
    if (missedTargetCount > 0 && targetBytes !== undefined) {
      parts.push(
        `${missedTargetCount} could not get under the ${formatBytes(targetBytes)} target.`
      );
    }
    if (withdrawnPdfaCount > 0) {
      parts.push(
        `${withdrawnPdfaCount} no longer claim PDF/A conformance. Turn on Preserve PDF/A under Custom Settings to keep it.`
      );
    }
    if (failures.length > 0) {
      parts.push(trText('Skipped: {{join}}.', { join: failures.join(', ') }));
    }
    const bwNote = describeBwBatch(bwOutcomes);
    if (bwNote) parts.splice(1, 0, bwNote);

    const hasProblems = failures.length > 0 || missedTargetCount > 0;
    showResult(
      run,
      {
        title: hasProblems ? 'Compression Finished' : 'Compression Complete',
        notes: parts.slice(1).join(' '),
        originalSize: totalOriginalSize,
        compressedSize: totalCompressedSize,
        blob: zipBlob,
        filename: 'compressed-pdfs.zip',
        count: compressedCount,
      },
      !(
        run.blackAndWhite &&
        bwOutcomes.length === compressedCount &&
        allPagesBw(bwOutcomes)
      )
    );
  };

  let running = false; // prevents duplicate runs from repeated clicks
  const compress = async () => {
    if (running) return;
    if (state.files.length === 0) {
      showAlert('No Files', 'Please select at least one PDF file.');
      return;
    }

    const needPassword = state.files.filter((file) => {
      const lock = fileLocks.get(file);
      return isProtected(lock) && (lock.status === 'wrong' || !lock.password);
    });
    if (needPassword.length > 0) {
      showAlert(
        'Password Needed',
        needPassword.length === 1
          ? trText(
              '{{name}} is password protected. Enter its password on the file card, then compress again.',
              { name: needPassword[0].name }
            )
          : trText(
              'These files are password protected: {{names}}. Enter their passwords on the file cards, or remove them, then compress again.',
              { names: needPassword.map((file) => file.name).join(', ') }
            ),
        'warning',
        () => lockViews.get(needPassword[0])?.input.focus()
      );
      return;
    }

    await execute({
      files: [...state.files],
      options: { ...options },
      targetBytes:
        targetSizeInput && targetSizeUnit
          ? targetSizeToBytes(
              Number(targetSizeInput.value),
              targetSizeUnit.value
            )
          : undefined,
      removeRestrictions: overrideInput?.checked ?? false,
      blackAndWhite: bwInput?.checked ?? false,
    });
  };

  // "Make it smaller / sharper" on the result view: the same files, password
  // state, target size and level-independent options, at another level.
  const rerun = async (level: QpdfCompressLevel) => {
    if (running || !lastRun) return;
    options = applyHyperPreset(level, lastRun.options);
    if (bwInput) bwInput.checked = lastRun.blackAndWhite;
    syncOptionControls(options);
    syncLevel();
    setCustomSettingsOpen(false);
    await execute({ ...lastRun, options: { ...options } });
  };

  const execute = async (run: CompressRunSettings) => {
    if (running) return;
    const { files } = run;
    running = true;
    try {
      if (files.length === 1) {
        await compressSingle(run);
      } else {
        await compressBatch(run);
      }
    } catch (e: unknown) {
      hideLoader();
      if (e instanceof HyperError && e.code === 'decrypt_failed') {
        const file = files[0];
        const lock = fileLocks.get(file);
        if (lock) {
          lock.attempt++;
          lock.status = lock.password ? 'wrong' : 'locked';
        }
        updateUI();
        showAlert(
          'Password Needed',
          trText(
            '{{name}} is password protected. Enter its password on the file card, then compress again.',
            { name: file.name }
          ),
          'warning',
          () => lockViews.get(file)?.input.focus()
        );
        return;
      }
      console.error('[CompressPDF] Error:', e);
      showAlert(
        'Error',
        trText('An error occurred during compression. Error: {{error}}', {
          error: e instanceof Error ? e.message : String(e),
        })
      );
    } finally {
      running = false;
    }
  };

  const handleFileSelect = async (files: ArrayLike<File> | null) => {
    if (files && files.length > 0) {
      const added: File[] = [];
      const rejected: string[] = [];
      for (const file of Array.from(files)) {
        if (hasPdfHeader(await file.slice(0, 1024).arrayBuffer())) {
          added.push(file);
        } else {
          rejected.push(file.name);
        }
      }
      if (rejected.length > 0) {
        showAlert(
          'Not a PDF',
          rejected.length === 1
            ? trText('{{name}} is not a valid PDF, so it was not added.', {
                name: rejected[0],
              })
            : trText(
                'These files are not valid PDFs, so they were not added: {{names}}.',
                { names: rejected.join(', ') }
              ),
          'warning'
        );
      }
      if (added.length === 0) return;
      for (const file of added) {
        fileLocks.set(file, { status: 'checking', password: '', attempt: 0 });
      }
      state.files = [...state.files, ...added];
      updateUI();

      for (const file of added) {
        const lock = fileLocks.get(file);
        if (!lock) continue;
        const opens = await tryPassword(file, '');
        if (fileLocks.get(file) !== lock || lock.status !== 'checking')
          continue;
        lock.status = opens === false ? 'locked' : 'open';
        if (lock.status === 'locked') updateUI();
        else checkForScans();
      }
    }
  };

  if (fileInput && dropZone) {
    fileInput.addEventListener('change', (e) => {
      handleFileSelect((e.target as HTMLInputElement).files);
    });

    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('bg-gray-700');
    });

    dropZone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dropZone.classList.remove('bg-gray-700');
    });

    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('bg-gray-700');
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        const pdfFiles = Array.from(files).filter(
          (f) =>
            f.type === 'application/pdf' ||
            f.name.toLowerCase().endsWith('.pdf')
        );
        handleFileSelect(pdfFiles);
      }
    });

    fileInput.addEventListener('click', () => {
      fileInput.value = '';
    });
  }

  if (addMoreBtn) {
    addMoreBtn.addEventListener('click', () => {
      fileInput.click();
    });
  }

  if (clearFilesBtn) {
    clearFilesBtn.addEventListener('click', () => {
      resetState();
    });
  }

  if (processBtn) {
    processBtn.addEventListener('click', compress);
  }

  applyDefaults();
  createIcons({ icons });
});
