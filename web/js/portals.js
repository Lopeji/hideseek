// See-through doorway pairs. Each visible doorway's view through its partner is drawn straight to the
// canvas and copied into a texture, so it gets exactly the colour handling and antialiasing of a direct
// render (a render target would change the output colour space of three's built-in materials).
import * as THREE from 'three';
import { crossPlayer, pairMatrix, toLocal } from './portalmath.js';

const UNIT = 0.0254;
const CLIP_FROM = 4;     // units the virtual camera must be behind the exit plane before oblique clipping
const CLIP_BIAS = 0.25;  // units
const MAX_VIEWS = 2;     // each live doorway draws the scene once more
const VIEW_RANGE = 3000; // units; farther doorways stay dark

const VS = /* glsl */`
  void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const FS = /* glsl */`
  uniform sampler2D view; uniform vec2 res;
  void main() { gl_FragColor = vec4(texture2D(view, gl_FragCoord.xy / res).rgb, 1.0); }`;

export class Portals {
  constructor(renderer, scene) {
    this.renderer = renderer;
    this.scene = scene;
    this.pairs = [];
    this.doors = [];
    this.group = new THREE.Group();
    scene.add(this.group);
    this.dark = new THREE.MeshBasicMaterial({ color: 0x000000, fog: false, side: THREE.DoubleSide });
    this.hidden = new THREE.MeshBasicMaterial({ visible: false });
    this.virtual = new THREE.PerspectiveCamera();
    this.virtual.matrixAutoUpdate = false;
    this.virtual.matrixWorldAutoUpdate = false;
    this.size = new THREE.Vector2();
    this.css = new THREE.Vector2();
    this.frustum = new THREE.Frustum();
    this.matrix = new THREE.Matrix4();
  }

  set(pairs) {
    for (const d of this.doors) {
      this.group.remove(d.mesh);
      d.plane.dispose();
      d.box.dispose();
      d.screen.dispose();
      d.texture?.dispose();
    }
    this.pairs = pairs ?? [];
    this.doors = [];
    for (const { a, b } of this.pairs) {
      const da = this.makeDoor(a, b), db = this.makeDoor(b, a);
      da.partner = db;
      db.partner = da;
      this.doors.push(da, db);
    }
  }

  makeDoor(def, exit) {
    const w = def.width * UNIT, h = def.height * UNIT;
    const plane = new THREE.PlaneGeometry(w, h).translate(0, h / 2, 0);   // faces +Z, the room side
    // used when the camera is almost in the plane: inner faces of a shallow box, so near clipping shows no wall
    const lift = 0.5 * UNIT;   // keeps the bottom face from z-fighting with the floor
    const box = new THREE.BoxGeometry(w, h - lift, 1).translate(0, (h + lift) / 2, -0.5);
    const screen = new THREE.ShaderMaterial({
      vertexShader: VS, fragmentShader: FS, toneMapped: false,
      uniforms: { view: { value: null }, res: { value: new THREE.Vector2(1, 1) } },
    });
    const mesh = new THREE.Mesh(plane, this.dark);
    mesh.position.fromArray(def.pos).multiplyScalar(UNIT);
    mesh.rotation.y = THREE.MathUtils.degToRad(def.yaw);
    this.group.add(mesh);
    mesh.updateMatrixWorld(true);
    const bounds = new THREE.Box3().setFromObject(mesh);
    return { def, exit, plane, box, screen, mesh, bounds, texture: null, partner: null };
  }

  // the doorway as a surface: the flat quad, or the box while the camera is within near-plane reach
  shape(door, eye, reach) {
    const { l, h, s } = toLocal(door.def, eye), { def, mesh } = door;
    const near = s > -reach && s < 2 && Math.abs(l) < def.width / 2 + 2 && h > -reach && h < def.height + reach;
    if (near) {
      mesh.geometry = door.box;
      mesh.scale.z = (reach + 4) * UNIT;
    } else {
      mesh.geometry = door.plane;
      mesh.scale.z = 1;
    }
    mesh.updateMatrixWorld(true);
    return near;
  }

  render(camera) {
    const { renderer, scene, doors } = this;
    camera.updateMatrixWorld();
    renderer.getDrawingBufferSize(this.size);
    renderer.getSize(this.css);
    this.frustum.setFromProjectionMatrix(this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));

    const e = camera.matrixWorld.elements;
    const eye = { x: e[12] / UNIT, y: e[13] / UNIT, z: e[14] / UNIT };
    if (!doors.length) { this.onView?.(eye); renderer.render(scene, camera); return; }
    const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / camera.zoom;
    const reach = camera.near * Math.sqrt(1 + tan * tan * (1 + camera.aspect * camera.aspect)) / UNIT + 1;

    let seen = [];
    for (const d of doors) {
      d.near = this.shape(d, eye, reach);
      if (d.near || (toLocal(d.def, eye).s < 0 && this.frustum.intersectsBox(d.bounds))) seen.push(d);
    }
    // only the nearest few doorways that share a map with the viewpoint get a live view
    for (const d of seen) d.dist = Math.hypot(d.def.pos[0] - eye.x, d.def.pos[1] - eye.y, d.def.pos[2] - eye.z);
    seen = seen.filter(d => d.near || (d.dist < VIEW_RANGE && (this.canSee?.(d.def.pos, eye) ?? true)))
      .sort((a, b) => a.dist - b.dist).slice(0, MAX_VIEWS);
    for (const d of seen) this.renderView(d, camera);

    // the views flattened every doorway, so shape them again for the real frame
    for (const d of doors) {
      this.shape(d, eye, reach);
      d.screen.side = d.near ? THREE.BackSide : THREE.FrontSide;
      d.screen.uniforms.res.value.copy(this.size);
      const m = seen.includes(d) ? d.screen : this.dark;
      // box faces: +z (index 4) is the open front
      d.mesh.material = d.near ? [m, m, m, m, this.hidden, m] : m;
    }
    this.onView?.(eye);
    renderer.render(scene, camera);
  }

  renderView(door, camera) {
    const { renderer, scene, virtual } = this;

    // other doorways look dark from inside a view (recursion depth 1); the exit itself is not drawn
    for (const d of this.doors) {
      d.mesh.geometry = d.plane;
      d.mesh.scale.z = 1;
      d.mesh.material = this.dark;
      d.mesh.visible = d !== door.partner;
    }

    const m = this.matrix.fromArray(pairMatrix(door.def, door.exit));
    m.elements[12] *= UNIT;
    m.elements[13] *= UNIT;
    m.elements[14] *= UNIT;
    virtual.matrixWorld.multiplyMatrices(m, camera.matrixWorld);
    virtual.matrixWorldInverse.copy(virtual.matrixWorld).invert();
    virtual.near = camera.near;
    virtual.far = camera.far;
    virtual.layers.mask = camera.layers.mask;
    virtual.projectionMatrix.copy(camera.projectionMatrix);
    this.clipToExit(door.exit);
    virtual.projectionMatrixInverse.copy(virtual.projectionMatrix).invert();

    const scissor = this.screenRect(door, camera);
    if (scissor) {
      renderer.setScissor(...scissor);
      renderer.setScissorTest(true);
    }
    const [x, y, z] = door.exit.pos;
    this.onView?.({ x, y: y + 1, z });
    renderer.render(scene, virtual);
    renderer.setScissorTest(false);
    renderer.setScissor(0, 0, this.css.x, this.css.y);

    const image = door.texture?.image;
    if (!image || image.width !== this.size.x || image.height !== this.size.y) {
      door.texture?.dispose();
      door.texture = new THREE.FramebufferTexture(this.size.x, this.size.y);
      door.screen.uniforms.view.value = door.texture;
    }
    renderer.copyFramebufferToTexture(door.texture);

    for (const d of this.doors) d.mesh.visible = true;
  }

  // Oblique near plane (Lengyel) on the exit doorway, so the wall behind it is not drawn.
  clipToExit(exit) {
    const { virtual } = this, e = virtual.matrixWorld.elements;
    const { s } = toLocal(exit, { x: e[12] / UNIT, y: e[13] / UNIT, z: e[14] / UNIT });
    // closer than this the wall (about 17 units back) is behind the camera anyway
    if (s < CLIP_FROM) return;
    const yaw = THREE.MathUtils.degToRad(exit.yaw);
    const normal = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));   // out of the wall
    const point = new THREE.Vector3().fromArray(exit.pos).addScaledVector(normal, -CLIP_BIAS).multiplyScalar(UNIT);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, point).applyMatrix4(virtual.matrixWorldInverse);
    const clip = new THREE.Vector4(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
    const p = virtual.projectionMatrix.elements;
    const q = new THREE.Vector4(
      (Math.sign(clip.x) + p[8]) / p[0], (Math.sign(clip.y) + p[9]) / p[5], -1, (1 + p[10]) / p[14]);
    clip.multiplyScalar(2 / clip.dot(q));
    p[2] = clip.x;
    p[6] = clip.y;
    p[10] = clip.z + 1;
    p[14] = clip.w;
  }

  // CSS-pixel rectangle covering the doorway, or null (whole screen) if it reaches behind the camera
  screenRect(door, camera) {
    if (door.near) return null;
    const { def, mesh } = door, v = new THREE.Vector3();
    let x0 = 1, y0 = 1, x1 = -1, y1 = -1;
    for (const [sx, sy] of [[-1, 0], [1, 0], [-1, 1], [1, 1]]) {
      v.set(sx * def.width / 2, sy * def.height, 0).multiplyScalar(UNIT).applyMatrix4(mesh.matrixWorld)
        .applyMatrix4(camera.matrixWorldInverse);
      if (v.z > -camera.near) return null;
      v.applyMatrix4(camera.projectionMatrix);
      x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x);
      y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
    }
    const px = (n, size) => (THREE.MathUtils.clamp(n, -1, 1) + 1) / 2 * size;
    const x = Math.max(0, Math.floor(px(x0, this.css.x)) - 2), y = Math.max(0, Math.floor(px(y0, this.css.y)) - 2);
    return [x, y, Math.ceil(px(x1, this.css.x)) + 2 - x, Math.ceil(px(y1, this.css.y)) + 2 - y];
  }

  cross(player) {
    return crossPlayer(this.pairs, player);
  }
}
