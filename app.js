(() => {
  'use strict';

  const DEFAULTS = Object.freeze({
    API_BASE: 'auto',
    PREDICT_PATH: '/predict',
    HEALTH_PATH: '/health',
    UNKNOWN_THRESHOLD: 0.35,
    REQUEST_TIMEOUT_MS: 30000,
    HEALTH_TIMEOUT_MS: 4000,
    HEALTH_INTERVAL_MS: 15000,
    ERASER_SCALE: 2.5,
    MAX_PIXEL_RATIO: 2,
    MAX_ALTERNATIVES: 3,
    EXPORT_SIZE: 512,
    EXPORT_PADDING: 0.12,
    EXPORT_MIN_SOURCE: 160,
    INK_ALPHA: 40,
    SCREEN_INK: '#f1f1f1',
    EXPORT_INK: '#000000',
    TOAST_MS: 2400,
  });

  const config = { ...DEFAULTS, ...(window.VORTAS_CONFIG || {}) };

  const $ = (id) => document.getElementById(id);

  const el = {
    app: $('app'),
    canvas: $('canvas'),
    hint: $('hint'),
    brand: $('brand'),
    brandLogo: $('brandLogo'),
    status: $('status'),
    statusText: $('statusText'),
    result: $('result'),
    resultClose: $('resultClose'),
    answerKicker: $('answerKicker'),
    answerLabel: $('answerLabel'),
    meter: $('meter'),
    meterFill: $('meterFill'),
    meterText: $('meterText'),
    answerDesc: $('answerDesc'),
    alts: $('alts'),
    altsTitle: $('altsTitle'),
    altsList: $('altsList'),
    errorTitle: $('errorTitle'),
    errorText: $('errorText'),
    retryBtn: $('retryBtn'),
    penBtn: $('penBtn'),
    eraserBtn: $('eraserBtn'),
    undoBtn: $('undoBtn'),
    redoBtn: $('redoBtn'),
    clearBtn: $('clearBtn'),
    brushSize: $('brushSize'),
    brushValue: $('brushValue'),
    recognizeBtn: $('recognizeBtn'),
    recognizeLabel: $('recognizeLabel'),
    toast: $('toast'),
  };

  const ctx = el.canvas.getContext('2d');

  const board = {
    ratio: 1,
    tool: 'pen',
    actions: [],
    redoStack: [],
    stroke: null,
    pointerId: null,
    revision: 0,
  };

  let busy = false;
  let toastTimer = 0;
  let resizeTimer = 0;

  class ReadableError extends Error {
    constructor(title, message) {
      super(message);
      this.title = title;
    }
  }

  const resolveApiBase = () => {
    if (typeof config.API_BASE === 'string' && config.API_BASE !== 'auto') {
      return config.API_BASE.replace(/\/+$/, '');
    }
    return location.protocol === 'file:' ? 'http://127.0.0.1:8000' : '';
  };

  const apiBase = resolveApiBase();
  const apiLabel = () => apiBase || location.origin;

  const attempt = (action) => {
    try {
      action();
    } catch (_) {
      return;
    }
  };

  const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  const toPercent = (probability) => {
    const value = Math.round(probability * 100);
    return probability > 0 && value === 0 ? '<1' : String(value);
  };

  const restartAnimation = (node, className) => {
    node.classList.remove(className);
    void node.offsetWidth;
    node.classList.add(className);
  };

  function showToast(message) {
    el.toast.textContent = message;
    el.toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('is-visible'), config.TOAST_MS);
  }

  const activeActions = () => {
    const lastClear = board.actions.map((action) => action.tool).lastIndexOf('clear');
    return board.actions.slice(lastClear + 1);
  };

  const hasStrokes = () => activeActions().some((action) => action.tool === 'pen');

  function applyBrush(target, stroke, color) {
    const erasing = stroke.tool === 'eraser';
    target.globalCompositeOperation = erasing ? 'destination-out' : 'source-over';
    target.strokeStyle = color;
    target.fillStyle = color;
    target.lineWidth = stroke.width;
    target.lineCap = 'round';
    target.lineJoin = 'round';
  }

  function paintDot(target, point, width) {
    target.beginPath();
    target.arc(point.x, point.y, width / 2, 0, Math.PI * 2);
    target.fill();
  }

  function paintSegment(target, points, index) {
    const previous = points[index - 1];
    const start = index === 1 ? previous : midpoint(points[index - 2], previous);
    const end = midpoint(previous, points[index]);
    target.beginPath();
    target.moveTo(start.x, start.y);
    target.quadraticCurveTo(previous.x, previous.y, end.x, end.y);
    target.stroke();
  }

  function paintTail(target, points) {
    if (points.length < 2) return;
    const start = midpoint(points[points.length - 2], points[points.length - 1]);
    const last = points[points.length - 1];
    target.beginPath();
    target.moveTo(start.x, start.y);
    target.lineTo(last.x, last.y);
    target.stroke();
  }

  function paintStroke(target, stroke, color) {
    applyBrush(target, stroke, color);
    paintDot(target, stroke.points[0], stroke.width);
    for (let i = 1; i < stroke.points.length; i++) paintSegment(target, stroke.points, i);
    paintTail(target, stroke.points);
  }

  function render() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, el.canvas.width, el.canvas.height);
    ctx.setTransform(board.ratio, 0, 0, board.ratio, 0, 0);
    for (const action of activeActions()) {
      if (action.tool !== 'clear') paintStroke(ctx, action, config.SCREEN_INK);
    }
    if (board.stroke) paintStroke(ctx, board.stroke, config.SCREEN_INK);
  }

  function fitCanvas() {
    const ratio = Math.min(window.devicePixelRatio || 1, config.MAX_PIXEL_RATIO);
    const width = Math.round(el.canvas.clientWidth * ratio);
    const height = Math.round(el.canvas.clientHeight * ratio);
    if (!width || !height) return;
    if (width === el.canvas.width && height === el.canvas.height && ratio === board.ratio) return;
    board.ratio = ratio;
    el.canvas.width = width;
    el.canvas.height = height;
    render();
  }

  function refreshControls() {
    el.undoBtn.disabled = board.actions.length === 0;
    el.redoBtn.disabled = board.redoStack.length === 0;
    el.hint.classList.toggle('is-hidden', Boolean(board.stroke) || hasStrokes());
  }

  function touchDrawing() {
    board.revision += 1;
    resultView.reset();
    refreshControls();
  }

  function setTool(tool) {
    board.tool = tool;
    el.penBtn.classList.toggle('is-selected', tool === 'pen');
    el.eraserBtn.classList.toggle('is-selected', tool === 'eraser');
    el.penBtn.setAttribute('aria-pressed', String(tool === 'pen'));
    el.eraserBtn.setAttribute('aria-pressed', String(tool === 'eraser'));
    el.canvas.style.cursor = tool === 'pen' ? 'crosshair' : 'cell';
  }

  function pointFromEvent(event) {
    const rect = el.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function beginStroke(event) {
    if (board.stroke) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();

    const scale = board.tool === 'eraser' ? config.ERASER_SCALE : 1;
    board.pointerId = event.pointerId;
    board.stroke = {
      tool: board.tool,
      width: Number(el.brushSize.value) * scale,
      points: [pointFromEvent(event)],
    };

    attempt(() => el.canvas.setPointerCapture(event.pointerId));

    applyBrush(ctx, board.stroke, config.SCREEN_INK);
    paintDot(ctx, board.stroke.points[0], board.stroke.width);
    touchDrawing();
  }

  function extendStroke(event) {
    if (!board.stroke || event.pointerId !== board.pointerId) return;
    event.preventDefault();

    const samples = typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : [];
    for (const sample of samples.length ? samples : [event]) {
      const points = board.stroke.points;
      points.push(pointFromEvent(sample));
      paintSegment(ctx, points, points.length - 1);
    }
  }

  function finishStroke(event) {
    if (!board.stroke) return;
    if (event && event.pointerId !== undefined && event.pointerId !== board.pointerId) return;

    paintTail(ctx, board.stroke.points);
    board.actions.push(board.stroke);
    board.redoStack = [];
    board.stroke = null;

    attempt(() => el.canvas.releasePointerCapture(board.pointerId));
    board.pointerId = null;
    refreshControls();
  }

  function undo() {
    if (board.stroke || !board.actions.length) return;
    board.redoStack.push(board.actions.pop());
    render();
    touchDrawing();
  }

  function redo() {
    if (board.stroke || !board.redoStack.length) return;
    board.actions.push(board.redoStack.pop());
    render();
    touchDrawing();
  }

  function clearBoard() {
    if (board.stroke) return;
    if (!hasStrokes()) {
      showToast('Холст уже пуст');
      return;
    }
    board.actions.push({ tool: 'clear' });
    board.redoStack = [];
    render();
    touchDrawing();
  }

  function findInkBounds() {
    const { width, height } = el.canvas;
    const { data } = ctx.getImageData(0, 0, width, height);
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < height; y++) {
      const row = y * width * 4;
      for (let x = 0; x < width; x++) {
        if (data[row + x * 4 + 3] > config.INK_ALPHA) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          maxY = y;
        }
      }
    }

    if (maxX < 0) return null;
    return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  }

  function createSquareCanvas(size) {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    return canvas;
  }

  function exportDrawing() {
    const bounds = findInkBounds();
    if (!bounds) return null;

    const size = config.EXPORT_SIZE;
    const longest = Math.max(bounds.width, bounds.height) / board.ratio;
    const side = Math.max(longest / (1 - 2 * config.EXPORT_PADDING), config.EXPORT_MIN_SOURCE);
    const centerX = (bounds.x + bounds.width / 2) / board.ratio;
    const centerY = (bounds.y + bounds.height / 2) / board.ratio;
    const scale = size / side;

    const layer = createSquareCanvas(size);
    const layerCtx = layer.getContext('2d');
    layerCtx.setTransform(scale, 0, 0, scale, -(centerX - side / 2) * scale, -(centerY - side / 2) * scale);
    for (const action of activeActions()) {
      if (action.tool !== 'clear') paintStroke(layerCtx, action, config.EXPORT_INK);
    }

    const target = createSquareCanvas(size);
    const targetCtx = target.getContext('2d');
    targetCtx.fillStyle = '#ffffff';
    targetCtx.fillRect(0, 0, size, size);
    targetCtx.drawImage(layer, 0, 0);
    return target;
  }

  const canvasToBlob = (canvas) =>
    new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob failed'))), 'image/png');
    });

  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function readErrorDetail(response) {
    try {
      const body = await response.json();
      if (body && typeof body.detail === 'string') return body.detail;
      if (body && typeof body.error === 'string') return body.error;
    } catch (_) {
      return '';
    }
    return '';
  }

  const modelStatus = (() => {
    let checking = false;
    let settled = false;

    function set(state, info = {}) {
      el.status.dataset.state = state;

      if (state === 'online') {
        const name = typeof info.model === 'string' ? info.model.trim() : '';
        el.statusText.textContent = 'Модель на связи';
        el.status.title = name || 'Сервер отвечает';
      } else if (state === 'offline') {
        el.statusText.textContent = info.reachable ? 'Модель не готова' : 'Модель не подключена';
        el.status.title = info.reachable
          ? info.detail || 'Сервер отвечает, но модель не готова'
          : `Сервер не отвечает по адресу ${apiLabel()}`;
      } else {
        el.statusText.textContent = 'Проверяю модель…';
        el.status.title = 'Проверить связь с моделью';
      }
    }

    async function check() {
      if (checking) return;
      checking = true;
      if (!settled) set('checking');

      try {
        const response = await fetchWithTimeout(
          apiBase + config.HEALTH_PATH,
          { cache: 'no-store' },
          config.HEALTH_TIMEOUT_MS,
        );

        if (!response.ok) {
          const detail = await readErrorDetail(response);
          set('offline', { reachable: Boolean(detail), detail });
          return;
        }

        const info = await response.json().catch(() => ({}));
        set('online', info);
      } catch (_) {
        set('offline');
      } finally {
        settled = true;
        checking = false;
      }
    }

    return {
      check,
      set,
      recheck() {
        settled = false;
        return check();
      },
    };
  })();

  const toProbability = (value) => {
    const number = typeof value === 'string' ? parseFloat(value.replace(',', '.')) : value;
    if (typeof number !== 'number' || !Number.isFinite(number)) return null;
    return Math.min(1, Math.max(0, number > 1 ? number / 100 : number));
  };

  function parsePrediction(data) {
    const malformed = () =>
      new ReadableError(
        'Неожиданный ответ сервера',
        'Сервер вернул ответ в формате, который сайт не понимает. Нужны поля label и confidence.',
      );

    if (!data || typeof data !== 'object') throw malformed();

    const rawTop = Array.isArray(data.top) ? data.top : Array.isArray(data.predictions) ? data.predictions : [];
    const top = rawTop
      .map((item) => ({
        label: String((item && (item.label ?? item.name)) ?? '').trim(),
        confidence: toProbability(item && (item.confidence ?? item.score ?? item.probability)),
      }))
      .filter((item) => item.label && item.confidence !== null);

    const label = (typeof data.label === 'string' && data.label.trim()) || (top[0] ? top[0].label : '');
    let confidence = toProbability(data.confidence ?? data.score);
    if (confidence === null && top[0]) confidence = top[0].confidence;
    if (confidence === null || (!label && typeof data.known !== 'boolean')) throw malformed();

    const known = typeof data.known === 'boolean' ? data.known : confidence >= config.UNKNOWN_THRESHOLD;
    if (known && !label) throw malformed();

    const description = typeof data.description === 'string' ? data.description.trim() : '';
    return { label, confidence, known, description, top };
  }

  const resultView = (() => {
    const boldText = (text) => {
      const node = document.createElement('b');
      node.textContent = text;
      return node;
    };

    const alternativeRow = (item) => {
      const row = document.createElement('li');

      const name = document.createElement('span');
      name.className = 'alt-name';
      name.textContent = item.label;
      name.title = item.label;

      const bar = document.createElement('span');
      bar.className = 'alt-bar';
      const fill = document.createElement('i');
      fill.style.width = `${Math.round(item.confidence * 100)}%`;
      bar.append(fill);

      const value = document.createElement('span');
      value.className = 'alt-pct';
      value.textContent = `${toPercent(item.confidence)}%`;

      row.append(name, bar, value);
      return row;
    };

    function renderAlternatives(items, title) {
      el.altsList.replaceChildren(...items.map(alternativeRow));
      el.altsTitle.textContent = title;
      el.alts.hidden = items.length === 0;
    }

    function animateMeter(value) {
      el.meter.setAttribute('aria-valuenow', String(value));
      el.meterFill.style.width = '0%';
      void el.meterFill.offsetWidth;
      el.meterFill.style.width = `${value}%`;
    }

    function show(prediction) {
      const { known, label, confidence, top, description } = prediction;
      el.result.dataset.state = known ? 'known' : 'unknown';

      if (known) {
        el.answerKicker.textContent = 'Это похоже на';
        el.answerLabel.textContent = label;
        el.meterText.replaceChildren(boldText(`${toPercent(confidence)}%`), ' уверенность');
        el.answerDesc.textContent = description;
        el.answerDesc.hidden = !description;
        const others = top
          .filter((item, index) => !(index === 0 && item.label === label))
          .slice(0, config.MAX_ALTERNATIVES);
        renderAlternatives(others, 'Другие варианты');
      } else {
        el.answerKicker.textContent = 'Нейросеть не уверена';
        el.answerLabel.textContent = 'Не знаю';
        el.meterText.replaceChildren('Лучший вариант набрал только ', boldText(`${toPercent(confidence)}%`));
        el.answerDesc.textContent =
          'Уверенности не хватает, чтобы назвать объект. Нарисуй крупнее, добавь детали или выбери другой ракурс.';
        el.answerDesc.hidden = false;
        const guesses = top.length ? top : label ? [{ label, confidence }] : [];
        renderAlternatives(guesses.slice(0, config.MAX_ALTERNATIVES), 'Ближайшие варианты');
      }

      animateMeter(Math.round(confidence * 100));
      restartAnimation(el.answerLabel, 'is-fresh');
    }

    function showError(error) {
      el.result.dataset.state = 'error';
      el.errorTitle.textContent = (error && error.title) || 'Не получилось распознать';
      el.errorText.textContent = (error && error.message) || 'Что-то пошло не так. Попробуй ещё раз.';
    }

    function reset() {
      if (el.result.dataset.state !== 'idle') el.result.dataset.state = 'idle';
    }

    return { show, showError, reset };
  })();

  function explainFailure(error) {
    if (error instanceof ReadableError) return error;
    if (error && error.name === 'AbortError') {
      return new ReadableError(
        'Модель не ответила',
        `Сервер не прислал ответ за ${Math.round(config.REQUEST_TIMEOUT_MS / 1000)} секунд. Проверь, что он запущен и не завис.`,
      );
    }
    return new ReadableError(
      'Нет связи с моделью',
      `Не удалось достучаться до ${apiLabel()}. Запусти сервер модели и проверь адрес в config.js.`,
    );
  }

  function setBusy(value) {
    busy = value;
    el.recognizeBtn.disabled = value;
    el.recognizeBtn.setAttribute('aria-busy', String(value));
    el.recognizeLabel.textContent = value ? 'Распознаю…' : 'Распознать';
    el.app.classList.toggle('is-scanning', value);
  }

  async function requestPrediction(canvas) {
    const form = new FormData();
    form.append('file', await canvasToBlob(canvas), 'drawing.png');

    const response = await fetchWithTimeout(
      apiBase + config.PREDICT_PATH,
      { method: 'POST', body: form },
      config.REQUEST_TIMEOUT_MS,
    );

    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw new ReadableError(
        `Сервер ответил ошибкой ${response.status}`,
        detail || 'Модель не смогла обработать рисунок. Подробности в терминале сервера.',
      );
    }

    return parsePrediction(await response.json().catch(() => null));
  }

  async function recognize() {
    if (busy || board.stroke) return;

    const drawing = exportDrawing();
    if (!drawing) {
      showToast('Сначала нарисуй что-нибудь');
      return;
    }

    const sentRevision = board.revision;
    setBusy(true);
    resultView.reset();

    try {
      const prediction = await requestPrediction(drawing);
      if (board.revision === sentRevision) resultView.show(prediction);
      modelStatus.set('online');
    } catch (error) {
      if (board.revision === sentRevision) resultView.showError(explainFailure(error));
      if (!(error instanceof ReadableError)) modelStatus.set('offline');
    } finally {
      setBusy(false);
    }
  }

  function initBrand() {
    const useText = () => el.brand.classList.add('no-logo');
    el.brandLogo.addEventListener('error', useText);
    if (el.brandLogo.complete && el.brandLogo.naturalWidth === 0) useText();
  }

  function onKeyDown(event) {
    const key = event.key.toLowerCase();
    const modifier = event.ctrlKey || event.metaKey;

    if (key === 'escape') {
      resultView.reset();
      return;
    }
    if (modifier && key === 'enter') {
      event.preventDefault();
      recognize();
      return;
    }
    if (modifier && key === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if (modifier && key === 'y') {
      event.preventDefault();
      redo();
      return;
    }
    if (modifier || event.altKey || document.activeElement instanceof HTMLInputElement) return;

    if (key === 'b' || key === 'и') setTool('pen');
    if (key === 'e' || key === 'у') setTool('eraser');
  }

  function bindEvents() {
    el.canvas.addEventListener('pointerdown', beginStroke);
    el.canvas.addEventListener('pointermove', extendStroke);
    el.canvas.addEventListener('pointerup', finishStroke);
    el.canvas.addEventListener('pointercancel', finishStroke);
    el.canvas.addEventListener('lostpointercapture', finishStroke);
    el.canvas.addEventListener('contextmenu', (event) => event.preventDefault());

    el.penBtn.addEventListener('click', () => setTool('pen'));
    el.eraserBtn.addEventListener('click', () => setTool('eraser'));
    el.undoBtn.addEventListener('click', undo);
    el.redoBtn.addEventListener('click', redo);
    el.clearBtn.addEventListener('click', clearBoard);
    el.brushSize.addEventListener('input', () => {
      el.brushValue.textContent = el.brushSize.value;
    });

    el.recognizeBtn.addEventListener('click', recognize);
    el.retryBtn.addEventListener('click', recognize);
    el.resultClose.addEventListener('click', resultView.reset);
    el.status.addEventListener('click', modelStatus.recheck);

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') modelStatus.check();
    });
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(fitCanvas, 120);
    });

    setInterval(() => {
      if (document.visibilityState === 'visible') modelStatus.check();
    }, config.HEALTH_INTERVAL_MS);
  }

  function start() {
    initBrand();
    bindEvents();
    fitCanvas();
    setTool('pen');
    refreshControls();
    modelStatus.check();
  }

  start();
})();
