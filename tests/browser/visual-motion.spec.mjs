import { test, expect } from "@playwright/test";

test("terrain strips preserve every mip pixel without synchronous WebGL queries", async ({ page }) => {
  await page.goto("/data-license.html");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const renderer = new THREE.WebGLRenderer(), gl = renderer.getContext();
    const levels = [];
    for (let size = 1024; ; size >>= 1) {
      const data = new Uint8Array(size * size * 4);
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        data.set([x % 251, y % 251, (x + y) % 251, 255], (y * size + x) * 4);
      }
      levels.push({ width: size, height: size, data });
      if (size === 1) break;
    }
    const makeTexture = () => {
      const texture = new THREE.DataTexture(new Uint8Array(1024 * 1024 * 4), 1024, 1024);
      texture.flipY = true; texture.generateMipmaps = true;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.needsUpdate = true; renderer.initTexture(texture);
      texture.generateMipmaps = false;
      return texture;
    };
    const control = makeTexture(), destination = makeTexture(), previous = makeTexture();
    const source = new THREE.DataTexture(), framebuffer = gl.createFramebuffer();
    const descriptor = Object.getOwnPropertyDescriptor(gl, "getParameter"), getParameter = gl.getParameter;
    let queries = 0, copies = 0;
    try {
      for (const [level, image] of levels.entries()) {
        const rows = Math.max(1, Math.floor(2 * 1024 * 1024 / (image.width * 4)));
        for (let row = 0; row < image.height; row += rows) {
          const height = Math.min(rows, image.height - row);
          source.image = { width: image.width, height,
            data: image.data.subarray(row * image.width * 4, (row + height) * image.width * 4) };
          renderer.copyTextureToTexture(source, control, null,
            new THREE.Vector2(0, image.height - row - height), 0, level);
        }
      }
      const view = Object.assign(Object.create(Map3DView.prototype), {
        renderer, detailSpareTexture: destination, detailSize: 256, detailScale: 4,
        detailUpload: { levels, level: 0, row: 0, x: 0, y: 0, revision: 1, shapes: [] },
        groundDetail: { material: { map: previous }, position: new THREE.Vector3() },
        terrainDetailTexture: { value: null }, terrainDetailBounds: new THREE.Vector4(), detailMap: {},
      });
      gl.getParameter = function (...args) { queries++; return getParameter.apply(this, args); };
      while (view.detailUpload) { view.uploadGroundDetail(); copies++; }
      if (descriptor) Object.defineProperty(gl, "getParameter", descriptor);
      else delete gl.getParameter;
      let identical = true, painted = true;
      const read = (texture, level, size) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D,
          renderer.properties.get(texture).__webglTexture, level);
        const pixels = new Uint8Array(size * size * 4);
        gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels;
      };
      for (const [level, image] of levels.entries()) {
        const expected = read(control, level, image.width), actual = read(destination, level, image.width);
        identical &&= expected.every((value, index) => value === actual[index]);
        painted &&= actual.some(value => value !== 0);
      }
      return { queries, copies, identical, painted, error: gl.getError(),
        swapped: view.groundDetail.material.map === destination };
    } finally {
      if (descriptor) Object.defineProperty(gl, "getParameter", descriptor);
      else delete gl.getParameter;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(framebuffer);
      for (const texture of [control, destination, previous, source]) texture.dispose();
      renderer.dispose(); renderer.forceContextLoss();
    }
  });
  expect(result).toEqual({ queries: 0, copies: 3, identical: true, painted: true, error: 0, swapped: true });
});

test("advertisement atlas renders chipped signs and shared animation through building fades", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { advertTexture, appendAdvertSign } = await import("/advertisement-signs.mjs?v=advert-face-wear-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const renderer = new THREE.WebGLRenderer();
    renderer.setSize(128, 128);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      renderer, scene: new THREE.Scene(), sceneSize: new THREE.Vector2(128, 128),
      resources: [], data: { backdrop: [] }, stream: {}, refreshRainFootprints() {},
    });
    view.buildCity();
    const atlas = view.advertMaterial.map.image;
    const alpha = atlas.getContext("2d").getImageData(0, 0, atlas.width / 8, atlas.height / 7).data;
    const cell = atlas.width / 8, scale = cell / 128;
    const left = 5 * scale, top = (128 - 118 / 1.9) / 2 * scale;
    const right = left + 118 * scale, bottom = top + 118 / 1.9 * scale;
    let edgePixels = 0, brokenEdgePixels = 0;
    for (let y = Math.ceil(top); y < Math.floor(bottom); y++) {
      for (let x = Math.ceil(left); x < Math.floor(right); x++) {
        if (Math.min(x - left, right - x, y - top, bottom - y) >= 6 * scale) continue;
        edgePixels++;
        brokenEdgePixels += Number(alpha[(y * cell + x) * 4 + 3] < 77);
      }
    }
    let chipped = 0, painted = 0;
    for (let i = 3; i < alpha.length; i += 4) {
      if (alpha[i] === 0) chipped++;
      if (alpha[i] === 255) painted++;
    }
    const positions = [], uvs = [];
    appendAdvertSign(positions, uvs, [[-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0]],
      [0, 0, -.18], 0, 0);
    const faceTexels = Math.abs(uvs[2] - uvs[0]) * atlas.width;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setAttribute("buildingFade", new THREE.Float32BufferAttribute(
      new Float32Array(positions.length / 3), 1));
    const mesh = new THREE.Mesh(geometry, view.advertMaterial);
    view.scene.add(mesh);
    const camera = new THREE.OrthographicCamera(-1.3, 1.3, 1.3, -1.3, .1, 20);
    camera.position.z = 5;
    const target = new THREE.WebGLRenderTarget(128, 128);
    renderer.setRenderTarget(target);
    const sample = material => {
      mesh.material = material;
      renderer.render(view.scene, camera);
      const pixels = new Uint8Array(128 * 128 * 4);
      renderer.readRenderTargetPixels(target, 0, 0, 128, 128, pixels);
      return pixels;
    };
    view.advertTime.value = 0;
    const first = sample(view.advertMaterial);
    const brightness = pixels => pixels.reduce((sum, value, i) => sum + (i % 4 === 3 ? 0 : value), 0);
    view.advertTime.value = Math.PI / 3.2;
    const bright = sample(view.advertMaterial);
    view.advertTime.value = 3 * Math.PI / 3.2;
    const dim = sample(view.advertMaterial);
    const pulseContrast = brightness(bright) / brightness(dim);
    camera.zoom = .125;
    camera.updateProjectionMatrix();
    const distant = sample(view.advertMaterial);
    const litPixels = pixels => pixels.reduce((sum, value, i) =>
      sum + Number(i % 4 === 0 && value + pixels[i + 1] + pixels[i + 2] > 0), 0);
    const distantPixels = litPixels(distant), closePixels = litPixels(first);
    const drawCalls = renderer.info.render.calls;
    camera.zoom = 1;
    camera.updateProjectionMatrix();
    view.advertTime.value = 1;
    const second = sample(view.advertMaterial);
    const fades = view.buildingFadeMaterials.get(view.advertMaterial);
    const masked = sample(fades.masked);
    geometry.getAttribute("buildingFade").array.fill(.5);
    geometry.getAttribute("buildingFade").needsUpdate = true;
    const faded = sample(fades.faded);
    const changed = first.some((value, i) => value !== second[i]);
    const visible = first.some((value, i) => i % 4 !== 3 && value > 0);
    const maskedVisible = masked.some((value, i) => i % 4 !== 3 && value > 0);
    const fadedVisible = faded.some((value, i) => i % 4 !== 3 && value > 0);
    const mipmapped = view.advertMaterial.map.generateMipmaps
      && view.advertMaterial.map.minFilter === THREE.LinearMipmapLinearFilter;
    const limited = advertTexture(1024);
    const fitsLimitedGpu = limited.image.width <= 1024 && limited.image.height <= 1024;
    limited.dispose();
    const interiorDamage = [0, 1, 3, 17].flatMap(style => [0, 1].map(seed => {
      const coords = [];
      appendAdvertSign([], coords, [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
        [0, 0, -.18], style, seed);
      const x0 = coords[0] * atlas.width, x1 = coords[2] * atlas.width;
      const y0 = (1 - coords[5]) * atlas.height, y1 = (1 - coords[1]) * atlas.height;
      const x = Math.ceil(x0 + (x1 - x0) * .25), y = Math.ceil(y0 + (y1 - y0) * .25);
      const width = Math.floor((x1 - x0) * .5), height = Math.floor((y1 - y0) * .5);
      const pixels = atlas.getContext("2d").getImageData(x, y, width, height).data;
      let missing = 0;
      for (let i = 3; i < pixels.length; i += 4) missing += Number(pixels[i] < 77);
      return missing / (width * height);
    }));
    geometry.dispose(); target.dispose();
    for (const resource of view.resources) resource.dispose();
    renderer.dispose(); renderer.forceContextLoss();
    return { chipped, painted, changed, visible, maskedVisible, fadedVisible,
      faceTexels, pulseContrast, distantPixels, closePixels, drawCalls, mipmapped, fitsLimitedGpu,
      brokenEdgeShare: brokenEdgePixels / edgePixels, interiorDamage };
  });
  expect(result.faceTexels).toBe(472);
  expect(result.pulseContrast).toBeGreaterThan(1.4);
  expect(result.distantPixels).toBeGreaterThan(0);
  expect(result.distantPixels).toBeLessThan(result.closePixels / 20);
  expect(result.drawCalls).toBe(1);
  expect(result.mipmapped).toBe(true);
  expect(result.fitsLimitedGpu).toBe(true);
  expect(result.brokenEdgeShare).toBeGreaterThan(0);
  for (const share of result.interiorDamage) {
    expect(share).toBeGreaterThan(.003);
    expect(share).toBeLessThan(.2);
  }
  expect(result.chipped).toBeGreaterThan(0);
  expect(result.painted).toBeGreaterThan(0);
  expect(result.visible).toBe(true);
  expect(result.changed).toBe(true);
  expect(errors).toEqual([]);
  expect(result.maskedVisible).toBe(true);
  expect(result.fadedVisible).toBe(true);
});

test("3D chase camera follows the taxi evenly when render start time jitters", async ({ page }) => {
  test.setTimeout(90000);
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
    defaultView: "3d", junctionSelector: false,
  })));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled({ timeout: 30000 });
  await page.locator("#start").click();
  await expect(page.locator("#map-3d")).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const render = Map3DView.prototype.render;
    let frame = 0;
    window.cameraSamples = [];
    Map3DView.prototype.render = function (...args) {
      // Simulate uneven physics/UI work before the render call within one animation frame.
      const until = performance.now() + (frame++ % 2 ? 6 : 0);
      while (performance.now() < until);
      const result = render.apply(this, args);
      window.cameraSamples.push({ camera: { x: this.lens.position.x, z: this.lens.position.z },
        taxi: { x: this.taxi.position.x, z: this.taxi.position.z } });
      return result;
    };
  });
  await page.keyboard.down("w");
  await page.waitForTimeout(4000);
  const samples = await page.evaluate(() => window.cameraSamples.splice(0));
  await page.keyboard.up("w");
  const ratios = [];
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1], samples[i]];
    const taxi = Math.hypot(b.taxi.x - a.taxi.x, b.taxi.z - a.taxi.z);
    if (taxi > 0.2) ratios.push(Math.hypot(b.camera.x - a.camera.x, b.camera.z - a.camera.z) / taxi);
  }
  expect(ratios.length).toBeGreaterThan(30);
  const worst = Math.max(...ratios.map(ratio => Math.abs(ratio - 1)));
  expect(worst).toBeLessThan(0.15);
});

for (const mode of ["2d", "3d"]) test(`${mode} renders interpolated motion and snaps when paused`, async ({ page }) => {
  test.setTimeout(90000);
  await page.addInitScript(mode => {
    localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({
      defaultView: mode, junctionSelector: false,
    }));
    window.visualSamples = [];
  }, mode);
  await page.route(/\/app\.mjs\?/, async route => {
    const response = await route.fetch();
    const source = await response.text();
    const render = "view.render(visualCar, visualState, lang, approach, preview);";
    expect(source).toContain(render);
    await route.fulfill({ response, body: source.replace(render, `
      ${render}
      window.visualSamples.push({
        visual: { x: visualCar.x, y: visualCar.y },
        current: { x: car.x, y: car.y },
        previous: previousCar && { x: previousCar.x, y: previousCar.y },
        alpha: Math.max(0, Math.min(1, stepBank * 60)), paused,
        taxi: view === map3d ? { x: map3d.taxi.position.x, y: map3d.taxi.position.z } : null,
      });
    `) });
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled({ timeout: 30000 });
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  if (mode === "3d") await expect(page.locator("#map-3d")).toBeVisible({ timeout: 30000 });
  await page.keyboard.down("w");
  await expect.poll(() => page.evaluate(() => window.visualSamples.filter(sample =>
    sample.previous && Math.hypot(sample.visual.x - sample.current.x,
      sample.visual.y - sample.current.y) > 1e-5).length)).toBeGreaterThan(5);
  await page.keyboard.up("w");
  const beforePause = await page.evaluate(() => window.visualSamples.length);
  await page.locator("#pause").click();
  await expect(page.locator("#pause-dialog")).toBeVisible();
  await expect.poll(() => page.evaluate(count =>
    window.visualSamples.slice(count).some(sample => sample.paused), beforePause)).toBe(true);
  const samples = await page.evaluate(() => window.visualSamples);
  const moving = samples.filter(sample => sample.previous &&
    Math.hypot(sample.current.x - sample.previous.x, sample.current.y - sample.previous.y) > 1e-5);
  expect(moving.length).toBeGreaterThan(5);
  for (const sample of moving) {
    expect(sample.visual.x).toBeCloseTo(sample.previous.x + (sample.current.x - sample.previous.x) * sample.alpha, 8);
    expect(sample.visual.y).toBeCloseTo(sample.previous.y + (sample.current.y - sample.previous.y) * sample.alpha, 8);
    if (mode === "3d") expect(sample.taxi).toEqual(sample.visual);
  }
  const paused = samples.slice(beforePause).filter(sample => sample.paused);
  expect(paused.length).toBeGreaterThan(0);
  for (const sample of paused) expect(sample.visual).toEqual(sample.current);
});
