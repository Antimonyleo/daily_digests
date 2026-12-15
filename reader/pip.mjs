// Shared Pip controller. Native templates inline this source; the static build
// exports the same function. No requests, Python runtime, or article HTML needed.
const pipInstances = new WeakMap();
function mountPip(root, { digestId, notes = [] } = {}) {
  if (!root || typeof digestId !== "string" || !digestId || digestId.length > 100) return () => {};
  const document = root.ownerDocument || root;
  const window = document.defaultView;
  const find = id => root.id === id ? root : root.querySelector(`#${id}`);
  const instance = find("tea-break");
  if (!instance || !window) return () => {};
  pipInstances.get(instance)?.();
  const TEA_NOTES = Array.isArray(notes) ? notes.filter(note => typeof note === "string").slice(0, 32).map(note => note.slice(0, 2000)) : [];
  const localStorage = {
    getItem: key => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
    removeItem: key => window.localStorage.removeItem(key),
  };
  const controller = new window.AbortController();
  let disposed = false;
  let observer = null;
  let bubbleObserver = null;
  const teaText = find("tea-note-text");
  const teaButton = find("tea-another");
  const teaBreak = find("tea-break");
  const teaPet = find("tea-pet");
  const teaLeafCount = find("tea-leaf-count");
  const teaLeafStorageKey = "dailydigest-tea-leaves:" + digestId;
  const pipPositionStorageKey = "dailydigest-pip-position";
  const pipChatStorageKey = "dailydigest-pip-chat";
  const teaDialog = instance.querySelector(".tea-dialog");
  const teaBreakOver = "Your cup is full. I’ll keep it warm while you read.";
  // A first display greets with one note. Only an explicit collapse is
  // remembered as closed, so later routes and cache takeovers keep the reader's
  // choice instead of re-deciding it.
  let chatOpen = true;
  try { chatOpen = localStorage.getItem(pipChatStorageKey) !== "closed"; } catch (_) {}
  let teaLeaves = 0;
  try {
    const savedTeaLeaves = Number.parseInt(localStorage.getItem(teaLeafStorageKey) || "0", 10);
    teaLeaves = Number.isFinite(savedTeaLeaves) ? Math.max(0, Math.min(10, savedTeaLeaves)) : 0;
  } catch (_) {}
  const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const pipDock = window.matchMedia("(min-width: 1440px)");
  let pipDrag = null;
  let pipLandTimer = null;

  // The note is chosen once, when a leaf is accepted (or on mount). Animation
  // timers only move the cup, leaf and count; they never rewrite the text.
  function renderNote() {
    if (!teaText) return;
    const note = teaLeaves >= 10 ? teaBreakOver : TEA_NOTES.length ? TEA_NOTES[teaLeaves % TEA_NOTES.length] : teaText.textContent;
    if (teaText.textContent !== note) teaText.textContent = note;
    if (teaBreak) teaBreak.dataset.noteKind = teaLeaves < 10 && note.startsWith("Lab joke") ? "joke" : "fact";
    fitPipBubble();
  }

  function syncLeafControls() {
    if (teaLeafCount) teaLeafCount.textContent = String(teaLeaves);
    if (!teaButton || teaLeaves < 10) return;
    teaButton.setAttribute("aria-label", "Ten leaves in Pip’s cup");
    teaButton.setAttribute("title", "Your cup is full");
    teaButton.disabled = true;
  }

  // The page's reading column, when Pip sits on a reading page.
  function readingColumn() {
    const main = teaBreak.closest?.("main");
    if (!main || !window.getComputedStyle) return null;
    const box = main.getBoundingClientRect(), style = window.getComputedStyle(main);
    return { left: box.left + (parseFloat(style.paddingLeft) || 0), right: box.right - (parseFloat(style.paddingRight) || 0) };
  }

  function fitPipBubble() {
    if (!teaDialog || !chatOpen || !teaPet || !teaPet.getClientRects().length) return;
    // In the page flow the note sits beside the cup and takes its own space,
    // so it never covers the article above or below.
    const inline = !teaBreak.dataset.positioned && window.getComputedStyle?.(teaBreak).position === "static";
    teaBreak.dataset.placement = inline ? "inline" : "floating";
    if (inline) {
      for (const name of ["left", "top", "width", "maxHeight"]) teaDialog.style[name] = "";
      delete teaBreak.dataset.bubble;
      return;
    }
    const dock = teaPet.getBoundingClientRect();
    // The bubble belongs to the cup: while an inline Pip is scrolled away, do
    // not leave its note pinned over the article at the viewport edge.
    const away = dock.bottom <= 0 || dock.top >= window.innerHeight || dock.right <= 0 || dock.left >= window.innerWidth;
    if (away) { teaBreak.dataset.bubble = "away"; return; }
    delete teaBreak.dataset.bubble;
    const leaf = teaButton?.getBoundingClientRect();
    const top = Math.min(dock.top, leaf?.top ?? dock.top);
    const bottom = Math.max(dock.bottom, leaf?.bottom ?? dock.bottom);
    const aboveSpace = Math.max(0, top - 22);
    const belowSpace = Math.max(0, window.innerHeight - bottom - 22);
    teaDialog.style.maxHeight = `${Math.max(44, Math.max(aboveSpace, belowSpace))}px`;
    // A cup in the margin keeps its note in that margin, narrowed if needed,
    // rather than letting it spill over the reading column.
    let minLeft = 8, maxRight = window.innerWidth - 8;
    const column = readingColumn();
    if (column && dock.right <= column.left) maxRight = column.left - 12;
    else if (column && dock.left >= column.right) minLeft = column.right + 12;
    if (maxRight - minLeft < 160) { minLeft = 8; maxRight = window.innerWidth - 8; }
    teaDialog.style.width = "";
    teaDialog.style.width = `${Math.min(teaDialog.offsetWidth, maxRight - minLeft)}px`;
    const width = teaDialog.offsetWidth, height = teaDialog.offsetHeight;
    teaDialog.style.left = `${Math.round(Math.max(minLeft, Math.min(maxRight - width, dock.left)))}px`;
    const above = top - height - 14;
    const below = bottom + 14;
    teaDialog.style.top = `${Math.round(Math.max(8, Math.min(window.innerHeight - height - 8, above >= 8 ? above : below)))}px`;
  }

  function setPipChat(open, persist = true) {
    chatOpen = Boolean(open);
    teaBreak.dataset.chat = chatOpen ? "open" : "closed";
    teaPet?.setAttribute("aria-expanded", String(chatOpen));
    if (persist) {
      try { localStorage.setItem(pipChatStorageKey, chatOpen ? "open" : "closed"); } catch (_) {}
    }
    fitPipBubble();
  }

  function clampPipPosition(x, y) {
    if (!teaBreak) return { x: 0, y: 0 };
    return {
      x: Math.max(8, Math.min(window.innerWidth - teaBreak.offsetWidth - 8, x)),
      y: Math.max(8, Math.min(window.innerHeight - teaBreak.offsetHeight - 8, y)),
    };
  }

  // A dropped cup must not cover the fixed Display or Back to top controls
  // (or hide under them).
  function clearOfDisplay(point) {
    if (!teaBreak) return point;
    const width = teaBreak.offsetWidth, height = teaBreak.offsetHeight;
    for (const id of ["display-menu-toggle", "back-to-top"]) {
      const control = document.getElementById(id);
      if (!control || !control.getClientRects().length) continue;
      const box = control.getBoundingClientRect();
      const overlaps = point.x < box.right + 8 && point.x + width > box.left - 8
        && point.y < box.bottom + 8 && point.y + height > box.top - 8;
      if (overlaps) point = { x: point.x, y: Math.max(8, box.top - height - 8) };
    }
    return point;
  }

  function setPipPosition(x, y, persist = true) {
    if (!teaBreak) return;
    teaBreak.dataset.positioned = "true";
    const point = persist ? clearOfDisplay(clampPipPosition(x, y)) : clampPipPosition(x, y);
    teaBreak.style.left = `${Math.round(point.x)}px`;
    teaBreak.style.top = `${Math.round(point.y)}px`;
    teaBreak.style.bottom = "auto";
    fitPipBubble();
    if (persist) {
      try { localStorage.setItem(pipPositionStorageKey, JSON.stringify(point)); } catch (_) {}
    }
  }

  function resetPipPosition(clearSaved = true) {
    if (!teaBreak) return;
    delete teaBreak.dataset.positioned;
    for (const name of ["left", "top", "bottom"]) teaBreak.style.removeProperty(name);
    if (clearSaved) {
      try { localStorage.removeItem(pipPositionStorageKey); } catch (_) {}
    }
    fitPipBubble();
  }

  function restorePipPosition() {
    if (teaBreak && !teaBreak.getClientRects().length) return;
    const moveHelp = find("pip-move-help");
    if (moveHelp) moveHelp.hidden = false;
    if (teaPet) {
      teaPet.tabIndex = 0;
      teaPet.setAttribute("role", "button");
      teaPet.setAttribute("aria-label", "Pip. Select for a fact or joke; drag or use arrow keys to move.");
      teaPet.setAttribute("aria-describedby", "pip-move-help");
    }
    try {
      const saved = JSON.parse(localStorage.getItem(pipPositionStorageKey) || "null");
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) setPipPosition(saved.x, saved.y, false);
    } catch (_) {}
    fitPipBubble();
  }

  function landPip() {
    if (!teaBreak) return;
    window.clearTimeout(pipLandTimer);
    teaBreak.classList.remove("is-dragging");
    teaBreak.classList.remove("is-dropping");
    resetPipLook();
    if (!pipMotionAllowed()) return;
    void teaBreak.offsetWidth;
    teaBreak.classList.add("is-dropping");
    pipLandTimer = window.setTimeout(() => teaBreak.classList.remove("is-dropping"), 360);
    schedulePipIdle();
  }

  function cancelPipDrag() {
    if (!pipDrag) return;
    const pointerId = pipDrag.pointerId;
    pipDrag = null;
    if (teaPet.hasPointerCapture(pointerId)) teaPet.releasePointerCapture(pointerId);
    teaBreak.classList.remove("is-dragging");
    resetPipLook();
    resetPipPosition(false);
    restorePipPosition();
    schedulePipIdle();
  }

  if (teaButton) {
    teaButton.disabled = !TEA_NOTES.length;
    teaButton.setAttribute("aria-label", "Drop a tea leaf into Pip’s cup for another science fact or joke");
    teaButton.setAttribute("title", "Drop a tea leaf into Pip’s cup");
  }
  renderNote();
  syncLeafControls();
  setPipChat(chatOpen, false);
  restorePipPosition();
  if (teaDialog && typeof window.ResizeObserver !== "undefined") {
    bubbleObserver = new window.ResizeObserver(fitPipBubble);
    bubbleObserver.observe(teaDialog);
    if (teaPet) bubbleObserver.observe(teaPet);
    if (teaButton) bubbleObserver.observe(teaButton);
  }
  if (pipDock.addEventListener) pipDock.addEventListener("change", restorePipPosition, { signal: controller.signal });
  window.addEventListener("resize", restorePipPosition, { signal: controller.signal });
  document.addEventListener("pipvisibilitychange", restorePipPosition, { signal: controller.signal });

  if (teaPet) {
    teaPet.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || pipDrag) return;
      const rect = teaBreak.getBoundingClientRect();
      pipDrag = {
        pointerId: event.pointerId,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
        startX: event.clientX, startY: event.clientY, moved: false,
      };
      finishLeafCycle();
      clearPipIdle();
      resetPipLook();
      teaPet.setPointerCapture(event.pointerId);
      event.preventDefault();
    }, { signal: controller.signal });
    teaPet.addEventListener("pointermove", (event) => {
      if (pipDrag && event.pointerId === pipDrag.pointerId) {
        if (!pipDrag.moved && Math.hypot(event.clientX - pipDrag.startX, event.clientY - pipDrag.startY) < 4) return;
        pipDrag.moved = true;
        teaBreak.classList.add("is-dragging");
        setPipPosition(event.clientX - pipDrag.offsetX, event.clientY - pipDrag.offsetY, false);
        return;
      }
    }, { signal: controller.signal });
    const finishPipDrag = (event) => {
      if (!pipDrag || event.pointerId !== pipDrag.pointerId) return;
      const rect = teaBreak.getBoundingClientRect();
      if (pipDrag.moved) setPipPosition(rect.left, rect.top);
      else setPipChat(!chatOpen);
      pipDrag = null;
      if (teaPet.hasPointerCapture(event.pointerId)) teaPet.releasePointerCapture(event.pointerId);
      landPip();
    };
    teaPet.addEventListener("pointerup", finishPipDrag, { signal: controller.signal });
    teaPet.addEventListener("pointercancel", cancelPipDrag, { signal: controller.signal });
    teaPet.addEventListener("lostpointercapture", cancelPipDrag, { signal: controller.signal });
    window.addEventListener("blur", cancelPipDrag, { signal: controller.signal });
    teaPet.addEventListener("keydown", (event) => {
      const rect = teaBreak.getBoundingClientRect();
      const movements = {
        ArrowLeft: [-18, 0], ArrowRight: [18, 0],
        ArrowUp: [0, -18], ArrowDown: [0, 18],
      };
      if (movements[event.key]) {
        event.preventDefault();
        finishLeafCycle();
        setPipPosition(rect.left + movements[event.key][0], rect.top + movements[event.key][1]);
        landPip();
      } else if (event.key === "Home") {
        event.preventDefault();
        finishLeafCycle();
        resetPipPosition();
        landPip();
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        finishLeafCycle();
        setPipChat(!chatOpen);
      } else if (event.key === "Escape") {
        event.preventDefault();
        setPipChat(false);
      }
    }, { signal: controller.signal });
  }
  // Impact, contentment, then a replacement leaf. Keep these durations aligned
  // with leaf-drop, pet-settle and leaf-regrow above.
  const LEAF_FALL_MS = 480;
  const LEAF_REST_MS = 420;
  const LEAF_REGROW_MS = 300;
  let leafTimer = null;
  let leafBusy = false;
  let pipIdleTimer = null;
  let pipIdleBeat = 0;
  function pipMotionAllowed() {
    if (disposed || !teaPet || document.hidden || reducedMotion.matches || !teaPet.getClientRects().length) return false;
    const rect = teaPet.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
  }
  function resetPipLook() {
    if (!teaPet) return;
    for (const name of ["--pet-look-x", "--pet-look-y", "--pet-tilt"]) teaPet.style.removeProperty(name);
  }
  function clearPipIdle() {
    window.clearTimeout(pipIdleTimer);
    if (teaBreak) teaBreak.classList.remove("is-blinking", "is-steaming", "is-curious");
  }
  function schedulePipIdle(continueCycle = false) {
    clearPipIdle();
    if (!continueCycle) pipIdleBeat = 0;
    if (!pipMotionAllowed() || leafBusy || pipDrag) return;
    // One gesture at a time, with 8–12 seconds of rest. Every third gesture
    // watches the leaf; a finished tea break gets a sleepy blink instead.
    pipIdleTimer = window.setTimeout(() => {
      if (!pipMotionAllowed() || leafBusy || pipDrag) return;
      pipIdleBeat = (pipIdleBeat + 1) % 3;
      teaBreak.style.setProperty("--steam-drift", `${(Math.random() * 6 - 3).toFixed(1)}px`);
      teaBreak.style.setProperty("--idle-direction", Math.random() < 0.5 ? "-1" : "1");
      teaBreak.classList.add(pipIdleBeat ? "is-steaming" : teaLeaves < 10 ? "is-curious" : "is-blinking");
      pipIdleTimer = window.setTimeout(() => schedulePipIdle(true), 2000);
    }, 8000 + Math.random() * 4000);
  }
  function finishLeafCycle() {
    window.clearTimeout(leafTimer);
    if (teaBreak) teaBreak.classList.remove("is-feeding", "is-sipping", "is-regrowing");
    if (leafBusy) syncLeafControls();
    leafBusy = false;
    if (teaButton) teaButton.removeAttribute("aria-disabled");
    schedulePipIdle();
  }
  function runLeafCycle() {
    if (!pipMotionAllowed()) {
      syncLeafControls();
      return;
    }
    clearPipIdle();
    resetPipLook();
    window.clearTimeout(pipLandTimer);
    teaBreak.classList.remove("is-dropping");
    leafBusy = true;
    teaButton.setAttribute("aria-disabled", "true");
    teaBreak.classList.add("is-feeding");
    // Inline Pip is scaled independently of the leaf; measure the actual rim
    // so the same motion lands correctly on mobile, desktop and compact views.
    const leaf = teaButton.querySelector(".tea-leaf-shape").getBoundingClientRect();
    const rim = teaPet.querySelector(".pet-rim").getBoundingClientRect();
    teaBreak.style.setProperty("--leaf-land-x", `${rim.left + rim.width / 2 - leaf.left - leaf.width / 2}px`);
    teaBreak.style.setProperty("--leaf-land-y", `${rim.top + rim.height / 2 - leaf.top - leaf.height / 2}px`);
    leafTimer = window.setTimeout(() => {
      teaBreak.classList.remove("is-feeding");
      teaBreak.classList.add("is-sipping");
      syncLeafControls();
      leafTimer = window.setTimeout(() => {
        teaBreak.classList.remove("is-sipping");
        if (teaLeaves < 10) teaBreak.classList.add("is-regrowing");
        leafTimer = window.setTimeout(finishLeafCycle, LEAF_REGROW_MS);
      }, LEAF_REST_MS);
    }, LEAF_FALL_MS);
  }
  function syncPipMotion() {
    if (!pipMotionAllowed()) {
      cancelPipDrag();
      finishLeafCycle();
      clearPipIdle();
      resetPipLook();
      window.clearTimeout(pipLandTimer);
      if (teaBreak) teaBreak.classList.remove("is-dropping");
    } else {
      schedulePipIdle();
    }
  }
  if (teaText && teaButton && TEA_NOTES.length) {
    teaButton.addEventListener("click", (event) => {
      // The second click of a double-click is the same gesture, including
      // under reduced motion where no feeding cycle blocks it.
      if (teaLeaves >= 10 || leafBusy || pipDrag || event?.detail > 1) return;
      teaLeaves = Math.min(10, teaLeaves + 1);
      // Save at acceptance so navigation or cancellation cannot lose a leaf.
      try { localStorage.setItem(teaLeafStorageKey, String(teaLeaves)); } catch (_) {}
      // Choose the one new note, then open: both land in the same frame.
      renderNote();
      setPipChat(true);
      runLeafCycle();
    }, { signal: controller.signal });
  }
  if (teaPet) {
    const stage = teaPet.closest(".pip-stage");
    stage.addEventListener("pointermove", (event) => {
      if (!finePointer.matches || !pipMotionAllowed() || pipDrag || leafBusy) return;
      schedulePipIdle();
      const box = teaPet.getBoundingClientRect();
      const x = Math.max(-1, Math.min(1, ((event.clientX - box.left) / box.width) * 2 - 1));
      const y = Math.max(-1, Math.min(1, ((event.clientY - box.top) / box.height) * 2 - 1));
      teaPet.style.setProperty("--pet-look-x", `${(x * 1.6).toFixed(2)}px`);
      teaPet.style.setProperty("--pet-look-y", `${(y * 1.2).toFixed(2)}px`);
      teaPet.style.setProperty("--pet-tilt", `${(x * 1.5).toFixed(2)}deg`);
    }, { signal: controller.signal });
    stage.addEventListener("pointerleave", resetPipLook, { signal: controller.signal });
  }
  document.addEventListener("visibilitychange", syncPipMotion, { signal: controller.signal });
  window.addEventListener("scroll", fitPipBubble, { passive: true, signal: controller.signal });
  window.addEventListener("resize", fitPipBubble, { signal: controller.signal });
  document.addEventListener("pipvisibilitychange", syncPipMotion, { signal: controller.signal });
  if (reducedMotion.addEventListener) reducedMotion.addEventListener("change", syncPipMotion, { signal: controller.signal });
  // Resizing can move the target rim mid-fall; settle rather than miss the cup.
  window.addEventListener("resize", () => { cancelPipDrag(); finishLeafCycle(); }, { signal: controller.signal });
  if (teaPet && typeof window.IntersectionObserver !== "undefined") {
    observer = new window.IntersectionObserver(syncPipMotion);
    observer.observe(teaPet);
  } else {
    window.addEventListener("scroll", syncPipMotion, { passive: true, signal: controller.signal });
  }
  schedulePipIdle();

  function cleanup() {
    if (disposed) return;
    disposed = true;
    controller.abort();
    observer?.disconnect();
    bubbleObserver?.disconnect();
    cancelPipDrag();
    finishLeafCycle();
    clearPipIdle();
    window.clearTimeout(pipLandTimer);
    resetPipLook();
    instance.classList.remove("is-dragging", "is-dropping");
    if (pipInstances.get(instance) === cleanup) pipInstances.delete(instance);
  }
  pipInstances.set(instance, cleanup);
  return cleanup;
}

export { mountPip };
