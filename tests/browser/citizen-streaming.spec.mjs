import { test, expect } from "@playwright/test";

test("2D citizens fade before the preload boundary without hiding the phone customer", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=destination-labels-1");
    const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
    const ratio = devicePixelRatio || 1;
    canvas.width = 1200 * ratio; canvas.height = 800 * ratio;
    const view = Object.assign(Object.create(MapView.prototype), {
      canvas, ctx, width: 1200, height: 800, ratio, compact: false, interactive: false,
      zoom: 1, overview: false, camera: { x: 0, y: 0 },
      data: { bounds: [-1000, -1000, 1000, 1000], driving: {} },
      unique: [], stops: [], drawTiles() {}, drawTransport() {},
    });
    const alphas = {};
    const fill = ctx.fill.bind(ctx);
    ctx.fill = (...args) => {
      if (ctx.fillStyle === "#c3d1dc" || ctx.fillStyle === "#ffac6e") {
        const x = Math.round(ctx.getTransform().e / ratio - 600);
        alphas[x] = ctx.globalAlpha;
      }
      return fill(...args);
    };
    const citizens = [100, 270, 300, 330].map(x => ({
      id: `${x}`, point: [x, 0], hailing: false,
    }));
    view.render({ x: 0, y: 0, heading: 0 }, {
      closed: [], traffic: {}, citizens, elapsed: 0, customer: [340, 0],
    }, "en");
    return alphas;
  });
  expect(result[100]).toBe(1);
  expect(result[270]).toBeCloseTo(5 / 6);
  expect(result[300]).toBeCloseTo(1 / 3);
  expect(result[330]).toBeUndefined();
  expect(result[340]).toBe(1);
});

test("3D does not create models for preloaded citizens beyond the fog", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog("#101a21", 65, 210);
    const lens = new THREE.PerspectiveCamera(48, 1, .3, 5000);
    lens.position.set(0, 5, 0); lens.lookAt(0, 5, -1);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: {} }, scene, lens, overview: false,
      taxi: new THREE.Group(), resources: [], stops: [], edges: new Map(),
    });
    view.buildCitizens();
    view.updateCitizens({ citizens: [
      { id: "near", point: [0, -30] },
      { id: "far", point: [0, -250] },
    ], elapsed: 0 }, { x: 0, y: 0 }, "en");
    return view.people.filter(item => item.group.visible).map(item => item.id);
  });
  expect(result).toEqual(["near"]);
});
