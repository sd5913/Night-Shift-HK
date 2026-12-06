import { test, expect } from "@playwright/test";

test("the opening story can be skipped to start the shift", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
    defaultView: "2d", reducedMotion: false,
  })));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(() => {
    let started;
    document.querySelector("#start").addEventListener("click", () => { started = performance.now(); }, { capture: true });
    const second = document.querySelectorAll(".intro-frame")[1];
    new MutationObserver(() => {
      if (second.classList.contains("active")) window.secondFrameDelay = performance.now() - started;
    }).observe(second, { attributes: true, attributeFilter: ["class"] });
  });
  await page.locator("#start").click();
  await expect(page.locator("#intro-dialog")).toBeVisible();
  await expect(page.locator(".intro-frame").first()).toHaveClass(/active/);
  await expect(page.locator("#intro-caption")).toHaveText("One night, he tried his luck at blackjack.");
  await expect.poll(() => page.evaluate(() => window.secondFrameDelay ?? 0)).toBeGreaterThanOrEqual(3000);
  await expect(page.locator("#intro-caption")).toHaveText("The cards turned. Every last dollar was gone.");
  await page.locator("#intro-skip").click();
  await expect(page.locator("#intro-dialog")).not.toBeVisible();
  await expect(page.locator("#welcome")).not.toBeVisible();
});

test("reduced motion starts the shift without the story animation", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#intro-dialog")).not.toBeVisible();
  await expect(page.locator("#welcome")).not.toBeVisible();
});

test("recovery opens the garage at a Mong Kok gas station", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
    defaultView: "2d", reducedMotion: true,
  })));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await page.locator("#garage").click();
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().includes("/commands")
      && response.request().postDataJSON()?.command?.action === "recover"),
    page.locator("#recover").click(),
  ]);
  expect(response.ok()).toBe(true);
  const state = await response.json();
  expect(state.gas_station_ready).toBe(true);
  expect(state.garage_ready).toBe(true);
  await expect(page.locator("#garage-dialog")).toBeVisible();
  await expect(page.locator("#refuel")).toContainText("$1 per %");
  await page.locator("#garage-close").click();
  await expect(page.locator("#garage-dialog")).not.toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.locator("#garage-dialog")).not.toBeVisible();
});

test("the in-game reduced motion setting also skips the story", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
    defaultView: "2d", reducedMotion: true,
  })));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#intro-dialog")).not.toBeVisible();
  await expect(page.locator("#welcome")).not.toBeVisible();
});

test("the complete story fades to black and pulls the 3D camera back before starting", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
    defaultView: "3d", reducedMotion: false,
  })));
  const unpauses = [];
  page.on("request", request => {
    if (request.url().includes("/commands")) {
      const command = request.postDataJSON()?.command;
      if (command?.action === "pause" && command.paused === false) unpauses.push(command);
    }
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=gas-forecourts-1");
    const render = Map3DView.prototype.render;
    window.introCameraDistances = [];
    Map3DView.prototype.render = function (...args) {
      const transitioning = this.introCameraWaiting || this.introCameraStart != null;
      const result = render.apply(this, args);
      if (transitioning) window.introCameraDistances.push({
        distance: this.lens.position.distanceTo(this.taxi.position),
        opacity: Number(getComputedStyle(document.querySelector("#intro-dialog")).opacity),
      });
      else if (document.querySelector("#welcome").open)
        window.introCameraBaseline = this.lens.position.distanceTo(this.taxi.position);
      return result;
    };
  });
  await expect.poll(() => page.evaluate(() => window.introCameraBaseline ?? 0)).toBeGreaterThan(5);
  await page.locator("#start").click();
  await expect(page.locator("#intro-dialog")).toHaveClass(/fade-to-black/, { timeout: 25000 });
  expect(unpauses).toHaveLength(0);
  await expect(page.locator("#intro-dialog")).toHaveClass(/reveal-game/);
  await expect(page.locator("#clock")).toHaveText("00:00");
  await expect(page.locator("#intro-dialog")).not.toBeVisible({ timeout: 5000 });
  await expect.poll(() => unpauses.length).toBe(1);
  const distances = await page.evaluate(() => window.introCameraDistances);
  expect(distances.length).toBeGreaterThan(2);
  const visible = distances.filter(sample => sample.opacity < .05);
  expect(visible.length).toBeGreaterThan(2);
  expect(visible[0].distance).toBeLessThan(5);
  expect(visible.at(-1).distance).toBeGreaterThan(visible[0].distance + 5);
  const baseline = await page.evaluate(() => window.introCameraBaseline);
  expect(Math.abs(visible.at(-1).distance - baseline)).toBeLessThan(1);
});

test("the complete story fades into the selected 2D view", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
    defaultView: "2d", reducedMotion: false,
  })));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#intro-dialog")).toHaveClass(/fade-to-black/, { timeout: 25000 });
  await expect(page.locator("#intro-dialog")).toHaveClass(/reveal-game/);
  await expect(page.locator("#intro-dialog")).not.toBeVisible({ timeout: 5000 });
  await expect(page.locator("#map")).toBeVisible();
  await expect(page.locator("#map-3d")).toBeHidden();
  await page.locator("#pause").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
});

test("junction direction keys preview while held, cancel on blur, and select on release", async ({ page }) => {
  const selections = [];
  page.on("request", request => {
    if (request.url().includes("/commands")) {
      const command = request.postDataJSON()?.command;
      if (command?.action === "select_road") selections.push(command);
    }
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  await page.keyboard.down("w");
  await expect(page.locator("#junction")).toBeVisible({ timeout: 20000 });
  await page.keyboard.up("w");
  const hud = await page.locator("#junction").boundingBox();
  const viewport = page.viewportSize();
  expect(Math.abs(hud.x + hud.width / 2 - viewport.width / 2)).toBeLessThan(2);
  expect(hud.y).toBeLessThan(100);
  expect(hud.x).toBeGreaterThanOrEqual(0);
  expect(hud.x + hud.width).toBeLessThanOrEqual(viewport.width);
  await expect(page.locator("#junction")).toHaveCSS("opacity", "0.7");
  const angles = await page.locator("#exits .exit-option").evaluateAll(buttons =>
    buttons.map(button => Number(button.dataset.angle)));
  expect(angles).toEqual([...angles].sort((a, b) => a - b));
  for (const shortcut of await page.locator("#exits .exit-shortcut").allTextContents()) {
    expect(shortcut).toMatch(/^[WASD]( \+ [WASD]( ×\d+)?)?$/);
  }
  expect(selections).toEqual([]);
  const option = page.locator("#exits .exit-option").first();
  const direction = await option.getAttribute("data-direction");
  const edge = await option.getAttribute("data-edge");
  const key = { straight: "ArrowUp", left: "ArrowLeft", right: "ArrowRight", uturn: "ArrowDown" }[direction];
  await page.keyboard.down(key);
  await expect(option).toHaveClass(/previewed/);
  await page.waitForTimeout(150);
  expect(selections).toEqual([]);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(option).not.toHaveClass(/previewed/);
  await page.keyboard.up(key);
  expect(selections).toEqual([]);
  await expect(page.locator("#junction")).toBeVisible();
  await page.keyboard.down(key);
  await expect(option).toHaveClass(/previewed/);
  await page.keyboard.up(key);
  await expect.poll(() => selections.length).toBe(1);
  expect(selections[0].exit).toBe(edge);
  await expect(page.locator("#junction")).not.toBeVisible();
  await expect(page.locator("#error-dialog")).not.toBeVisible();
});

test("Waterloo sub-road mode stays locked until its main key is released", async ({ page }) => {
  const selections = [];
  page.on("request", request => {
    if (request.url().includes("/commands")) {
      const command = request.postDataJSON()?.command;
      if (command?.action === "select_road") selections.push(command);
    }
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  await page.keyboard.down("w");
  await expect(page.locator("#junction")).toBeVisible({ timeout: 20000 });
  await page.keyboard.up("w");
  // Reproduce the reported Waterloo/Ferry angles on three real, connected exits.
  await page.locator("#exits .exit-option").evaluateAll(buttons => {
    if (buttons.length !== 3) throw new Error("Expected three real junction exits");
    buttons.forEach((button, i) => {
      button.dataset.direction = i === 0 ? "left" : "straight";
      button.dataset.angle = String([-0.7612558769673607, -0.36676369551951105, 0.22857796116330523][i]);
    });
  });
  const buttons = page.locator("#exits .exit-option");
  await page.keyboard.down("a");
  await expect(buttons.nth(0)).toHaveClass(/previewed/);
  await page.keyboard.down("w");
  await expect(buttons.nth(2)).toHaveClass(/previewed/);
  await page.keyboard.up("a");
  await page.keyboard.down("a");
  await expect(buttons.nth(1)).toHaveClass(/previewed/);
  await page.keyboard.up("a");
  await expect(buttons.nth(2)).toHaveClass(/previewed/);
  expect(selections).toEqual([]);
  await page.keyboard.down("a");
  await expect(buttons.nth(1)).toHaveClass(/previewed/);
  await page.keyboard.up("w");
  await expect(buttons.nth(1)).toHaveClass(/previewed/);
  await page.waitForTimeout(200);
  await expect(buttons.nth(0)).toHaveClass(/previewed/);
  expect(selections).toEqual([]);
  await page.keyboard.down("w");
  await page.keyboard.up("a");
  await page.keyboard.down("a");
  await expect(buttons.nth(1)).toHaveClass(/previewed/);
  const edge = await buttons.nth(1).getAttribute("data-edge");
  // Dispatch both releases in one browser turn to stay within the real grace window.
  await page.evaluate(() => {
    for (const key of ["w", "a"]) window.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
  });
  await page.keyboard.up("w");
  await page.keyboard.up("a");
  await expect.poll(() => selections.length).toBe(1);
  expect(selections[0].exit).toBe(edge);
  await expect(page.locator("#junction")).not.toBeVisible();
  await expect(page.locator("#error-dialog")).not.toBeVisible();
});

test("losing focus clears controls without opening pause and explicit pause still works", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  await page.locator("#phone-toggle").click();
  await page.locator("#available-orders .order-accept").first().click();
  await expect(page.locator("#status")).toContainText("green marker");
  await page.keyboard.down("w");
  await expect(page.locator("#speed")).not.toHaveText("0");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  const speed = Number(await page.locator("#speed").textContent());
  await expect.poll(async () => Number(await page.locator("#speed").textContent())).toBeLessThan(speed);
  await expect(page.locator("#pause-dialog")).not.toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
  });
  await expect(page.locator("#pause-dialog")).not.toBeVisible();
  await page.keyboard.up("w");
  await page.locator("#pause").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
  await page.locator("#resume").click();
  await page.keyboard.press("Escape");
  await expect(page.locator("#pause-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#pause-dialog")).not.toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#pause-dialog")).toBeVisible();
});

test("pause preserves moving speed through resume while garage still stops the taxi", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
    defaultView: "2d",
  })));
  const pauseResponse = paused => page.waitForResponse(response => {
    const request = response.request();
    if (!request.url().includes("/commands")) return false;
    const command = request.postDataJSON()?.command;
    return command?.action === "pause" && command.paused === paused;
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await page.keyboard.down("w");
  await expect.poll(async () => Number(await page.locator("#speed").textContent())).toBeGreaterThan(5);
  const [pausedResponse] = await Promise.all([pauseResponse(true), page.keyboard.press("Escape")]);
  await page.keyboard.up("w");
  await expect(page.locator("#pause-dialog")).toBeVisible();
  const pausedState = await pausedResponse.json();
  expect(pausedState.speed).toBeGreaterThan(1);
  const speed = await page.locator("#speed").textContent();
  expect(Number(speed)).toBeGreaterThan(0);
  const clock = await page.locator("#clock").textContent();
  await page.waitForTimeout(500);
  await expect(page.locator("#speed")).toHaveText(speed);
  await expect(page.locator("#clock")).toHaveText(clock);
  const [resumedResponse] = await Promise.all([pauseResponse(false), page.locator("#resume").click()]);
  expect((await resumedResponse.json()).speed).toBe(pausedState.speed);
  await expect(page.locator("#pause-dialog")).not.toBeVisible();

  const [garageResponse] = await Promise.all([pauseResponse(true), page.locator("#garage").click()]);
  await expect(page.locator("#garage-dialog")).toBeVisible();
  expect((await garageResponse.json()).speed).toBe(0);
});

test("start, manual driving, pause, language, and garage", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  await page.locator("#phone-toggle").click();
  await page.locator("#available-orders .order-accept").first().click();
  await expect(page.locator("#status")).toContainText("green marker");
  await page.keyboard.down("w");
  await page.waitForTimeout(650);
  await page.keyboard.up("w");
  await expect(page.locator("#speed")).not.toHaveText("0");
  await page.locator("#pause").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
  const clock = await page.locator("#clock").textContent();
  await page.waitForTimeout(500);
  await expect(page.locator("#clock")).toHaveText(clock);
  await page.locator("#resume").click();
  await page.locator("#language").click();
  await expect(page.locator("#status")).toContainText("上車點");
  await page.locator("#garage").click();
  await expect(page.locator("#garage-dialog")).toBeVisible();
  await expect(page.locator("#phone-toggle")).toHaveAttribute("aria-expanded", "false");
  await page.locator("#recover").click();
  await expect(page.locator("#money")).toHaveText("$100");
  await expect(page.locator("#efficiency")).toBeEnabled();
  await page.locator("#efficiency").click();
  await expect(page.locator("#money")).toHaveText("$0");
  await expect(page.locator("#efficiency")).toBeDisabled();
  expect(errors).toEqual([]);
});

test("touch controls, responsive layout, and visible attribution", async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  const footer = page.locator(".attribution");
  await expect(footer).toBeVisible();
  const box = await footer.boundingBox();
  const size = page.viewportSize();
  expect(box.y + box.height).toBeLessThanOrEqual(size.height);
  if (testInfo.project.name === "phone") {
    const gas = page.locator("[data-control=gas]");
    const brake = page.locator("[data-control=brake]");
    await expect(gas).toBeVisible();
    await expect(gas).toHaveAccessibleName("Accelerator");
    await expect(brake).toHaveAccessibleName("Brake / reverse");
    await expect(gas.locator("svg")).toBeVisible();
    await expect(brake.locator("svg")).toBeVisible();
    await expect(gas.locator("path").first()).toHaveCSS("fill", "rgba(217, 176, 76, 0.91)");
    await expect(gas.locator("path").last()).toHaveCSS("stroke", "rgb(24, 36, 45)");
    await expect(brake.locator("path").first()).toHaveCSS("fill", "rgba(25, 44, 56, 0.91)");
    await expect(brake.locator("path").last()).toHaveCSS("stroke", "rgb(255, 169, 159)");
    await expect(gas).toHaveText("");
    await expect(brake).toHaveText("");
    const pedal = await gas.boundingBox();
    const brakeBox = await brake.boundingBox();
    expect(pedal.height).toBeGreaterThan(pedal.width);
    expect(brakeBox.width).toBeGreaterThan(brakeBox.height);
    expect(Math.min(pedal.width, brakeBox.height)).toBeGreaterThanOrEqual(44);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart",
      touchPoints: [{ x: pedal.x + pedal.width / 2, y: pedal.y + pedal.height / 2 }] });
    await expect(gas).toHaveClass(/pressed/);
    await page.waitForTimeout(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.locator("#speed")).not.toHaveText("0");
    const speed = Number(await page.locator("#speed").textContent());
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart",
      touchPoints: [{ x: brakeBox.x + brakeBox.width / 2, y: brakeBox.y + brakeBox.height / 2 }] });
    await expect(brake).toHaveClass(/pressed/);
    await expect.poll(async () => Number(await page.locator("#speed").textContent())).toBeLessThan(speed);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    await expect(brake).not.toHaveClass(/pressed/);
    await page.locator("#language").click();
    await expect(gas).toHaveAccessibleName("油門");
    await expect(brake).toHaveAccessibleName("煞車 / 倒車");
    await expect(gas.locator("svg")).toBeVisible();
    await expect(brake.locator("svg")).toBeVisible();
  }
  await page.screenshot({ path: testInfo.outputPath("game.png") });
});

test("ordinary real-map junctions stay manual and movement remains within road corridors", async ({ page }) => {
  const moves = [];
  page.on("response", async response => {
    if (response.url().includes("/commands") && response.ok()) {
      const body = await response.json();
      if (body.elapsed > 0) moves.push(body);
    }
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  await page.keyboard.down("w");
  await page.waitForTimeout(6500);
  await page.keyboard.up("w");
  await page.locator("#pause").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
  await expect(page.locator("#error-dialog")).not.toBeVisible();
  await expect(page.locator("#junction")).not.toBeVisible();
  expect(moves.length).toBeGreaterThan(5);
  const map = await (await page.request.get("/api/map")).json();
  const edges = new Map(map.edges.map(e => [e.id, e]));
  for (const position of moves) {
    const edge = edges.get(position.edge), a = map.nodes[edge.a], b = map.nodes[edge.b];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((position.x - a[0]) * dx + (position.y - a[1]) * dy) / (dx * dx + dy * dy)));
    const distance = Math.hypot(position.x - a[0] - t * dx, position.y - a[1] - t * dy);
    expect(distance + map.driving.taxi_radius).toBeLessThanOrEqual(map.driving.widths[edge.kind] / 2 + 1e-5);
  }
});

test("brake pedal holds low-speed reverse without leaving the road", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  await page.keyboard.down("s");
  await expect(page.locator("#drive-mode")).toHaveText("REVERSE");
  await page.keyboard.up("s");
  await page.locator("#pause").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
  await expect(page.locator("#error-dialog")).not.toBeVisible();
});

test("space handbrake slows without reversing and Escape opens pause menu", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await page.keyboard.down("w");
  await page.waitForTimeout(1200);
  await page.keyboard.up("w");
  const before = Number(await page.locator("#speed").textContent());
  expect(before).toBeGreaterThan(0);

  await page.keyboard.down("Space");
  await page.waitForTimeout(1000);
  await page.keyboard.up("Space");
  const after = Number(await page.locator("#speed").textContent());
  expect(after).toBeLessThan(before);
  await expect(page.locator("#drive-mode")).toBeHidden();

  await page.keyboard.press("Escape");
  await expect(page.locator("#pause-dialog")).toBeVisible();
});

test("lost connection pauses and offers idempotent retry", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await page.route("**/api/sessions/*/commands", route => route.abort());
  await page.keyboard.down("w");
  await expect(page.locator("#error-dialog")).toBeVisible();
  await page.keyboard.up("w");
  await expect(page.locator("#retry")).toBeVisible();
  await page.unroute("**/api/sessions/*/commands");
  await page.locator("#retry").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
  await expect(page.locator("#error-dialog")).not.toBeVisible();
});

test("slow movement acknowledgements apply backpressure without corrupting commands", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  let delayed = false;
  await page.route("**/api/sessions/*/commands", async route => {
    const command = route.request().postDataJSON().command;
    if (command.action === "move" && !delayed) {
      delayed = true;
      await new Promise(resolve => setTimeout(resolve, 2800));
    }
    await route.continue();
  });
  await page.waitForTimeout(4000);
  expect(delayed).toBe(true);
  await page.locator("#pause").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
  await expect(page.locator("#error-dialog")).not.toBeVisible();
});
