// First-person knives, drawn over the world. Our own shapes and names, built from code.
import * as THREE from 'three';

const steel = c => new THREE.MeshStandardMaterial({ color: c, metalness: 0.85, roughness: 0.28 });
const matte = c => new THREE.MeshStandardMaterial({ color: c, metalness: 0.1, roughness: 0.75 });

// blade outline in the knife's side view (x forward, y up), in decimetres
const KNIVES = [
  { name: 'Ridgeback', blade: 0xc9d1d8, grip: 0x26292e,
    draw: s => s.moveTo(0, -.16).lineTo(1.45, -.16).quadraticCurveTo(2.0, -.08, 2.3, .2).lineTo(1.75, .14).quadraticCurveTo(1.6, .24, 1.4, .18).lineTo(0, .18) },
  { name: 'Sickle', blade: 0x4a6fa5, grip: 0x14161a, ring: true,
    draw: s => s.moveTo(0, -.15).quadraticCurveTo(.95, -.05, 1.45, -.95).quadraticCurveTo(1.75, .05, .85, .24).quadraticCurveTo(.4, .3, 0, .18) },
  { name: 'Butcher', blade: 0x8f969c, grip: 0x5a3b22,
    draw: s => s.moveTo(0, -.3).lineTo(1.7, -.34).lineTo(1.82, .34).quadraticCurveTo(.9, .42, 0, .2) },
];

function build({ blade, grip, ring, draw }) {
  const knife = new THREE.Group();
  const shape = new THREE.Shape();
  draw(shape);
  const flat = new THREE.ExtrudeGeometry(shape, { depth: .04, bevelEnabled: true, bevelThickness: .025, bevelSize: .03, bevelSegments: 2 });
  flat.translate(0, 0, -.02);
  knife.add(new THREE.Mesh(flat, steel(blade)));
  const part = (geometry, material, x, y, z, rz = 0) => {
    const m = new THREE.Mesh(geometry, material);
    m.position.set(x, y, z);
    m.rotation.z = rz;
    knife.add(m);
  };
  part(new THREE.BoxGeometry(.12, .52, .2), steel(0x3b3f45), 0, 0, 0);                       // guard
  part(new THREE.CapsuleGeometry(.14, .9, 4, 10), matte(grip), -.6, -.02, 0, Math.PI / 2);   // grip
  for (const x of [-.35, -.6, -.85]) part(new THREE.TorusGeometry(.142, .018, 6, 16), matte(0x000000), x, -.02, 0, 0);
  knife.children.slice(-3).forEach(m => m.rotation.y = Math.PI / 2);
  if (ring) part(new THREE.TorusGeometry(.2, .06, 8, 20), steel(blade), -1.3, -.02, 0);
  // the hand: a gloved fist round the grip and a sleeve running off screen
  part(new THREE.BoxGeometry(.62, .5, .5), matte(0x2c2f33), -.6, -.08, .02);
  for (const x of [-.82, -.67, -.52, -.37]) part(new THREE.CapsuleGeometry(.075, .3, 3, 8), matte(0x34383d), x, -.14, -.26, 0);
  part(new THREE.CylinderGeometry(.34, .44, 2.6, 12), matte(0x3d4a3a), -1.9, -.75, .1, Math.PI / 2 + 1.1);
  knife.scale.setScalar(.1);
  return knife;
}

export function createKnife() {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(55, 1, 0.01, 10);
  const sun = new THREE.DirectionalLight(0xfff2dd, 2.6);
  sun.position.set(-1, 2, 1.5);
  scene.add(new THREE.HemisphereLight(0xdbe8ff, 0x58503f, 1.6), sun);
  const hold = new THREE.Group(), models = KNIVES.map(build);
  scene.add(hold);
  hold.add(...models);
  let current = 0, action = null, t = 0, bob = 0;
  const LENGTH = { draw: .45, slash: .32, stab: .5, inspect: 1.8 };

  function start(name) { action = name; t = 0; }
  function select(i) {
    current = (i + KNIVES.length) % KNIVES.length;
    models.forEach((m, k) => { m.visible = k === current; });
    start('draw');
    return KNIVES[current].name;
  }
  select(0);

  return {
    next: () => select(current + 1),
    // false while the last swing is still going
    swing(name) {
      if (action && action !== 'inspect' && t < LENGTH[action] * .8) return false;
      start(name);
      return true;
    },
    inspect: () => start('inspect'),
    render(renderer, aspect, dt, speed, onGround) {
      camera.aspect = aspect;
      camera.updateProjectionMatrix();
      t += dt;
      const run = onGround ? Math.min(speed / 250, 1) : 0;
      bob += dt * 11 * run;
      // rest pose: low right, blade pointing forward and a little inwards
      let x = .17 + Math.sin(bob) * .008 * run, y = -.14 - Math.abs(Math.cos(bob)) * .01 * run, z = -.42;
      let rx = .15, ry = 1.95, rz = .12;
      const k = action ? Math.min(t / LENGTH[action], 1) : 1, arc = Math.sin(k * Math.PI);
      if (action === 'draw') { y -= (1 - k) ** 2 * .3; rz -= (1 - k) * 1.6; }
      if (action === 'slash') { x -= arc * .3; y += arc * .07; ry += arc * .9; rz += arc * .9; rx -= arc * .5; }
      if (action === 'stab') { z -= arc * .2; x -= arc * .1; y += arc * .04; ry -= arc * .35; }
      if (action === 'inspect') {
        const up = Math.min(1, Math.min(k, 1 - k) * 5);
        x -= up * .12; y += up * .06; ry += up * .9; rx += up * Math.sin(k * Math.PI * 3) * 1.3;
      }
      if (k >= 1) action = null;
      hold.position.set(x, y, z);
      hold.rotation.set(rx, ry, rz);
      const auto = renderer.autoClear;
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.render(scene, camera);
      renderer.autoClear = auto;
    },
  };
}
