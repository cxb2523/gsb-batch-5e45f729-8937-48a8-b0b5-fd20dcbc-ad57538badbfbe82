import * as THREE from "three";

/**
 * Centralized management of the planar clipping of a scene.
 *
 * The module owns every visual artifact created for a clipping (the stencil
 * groups that compute the cut surface and the colored cap meshes that draw it)
 * and keeps the clipping planes of every clippable mesh in sync with the
 * current geometry. Rebuilding from scratch on every change makes the result
 * idempotent: applying a clipping, toggling the reverse view or offsetting a
 * mesh always leaves a single, up-to-date section without leftover objects.
 */

const CLIPPING_GROUP_NAME = "ClippingGroup";
const CLIPPING_CAP_PREFIX = "Clipping";

/**
 * Returns the meshes that can be clipped.
 *
 * Both the imported meshes (children of the "Import" group) and the offset
 * meshes (created by the Offset tool and attached to the scene root) are
 * clippable, otherwise an offset mesh would pierce through the cut surface.
 * @param {THREE.Scene} scene The scene containing the meshes
 * @returns {THREE.Mesh[]} The clippable meshes
 */
export const getClippableMeshes = (scene) => {
  const meshes = [];

  scene.children.forEach((object) => {
    if (object.type === "Group" && object.name === "Import") {
      object.children.forEach((mesh) => {
        if (mesh.isMesh) {
          meshes.push(mesh);
        }
      });
    } else if (object.isMesh && object.name.startsWith("Offset ")) {
      meshes.push(object);
    }
  });

  return meshes;
};

/**
 * Disposes the GPU resources of a material and of every texture it owns.
 * @param {THREE.Material} material The material to dispose
 */
const disposeMaterial = (material) => {
  if (!material) {
    return;
  }

  Object.keys(material).forEach((key) => {
    const value = material[key];
    if (value && value.isTexture) {
      value.dispose();
    }
  });

  material.dispose();
};

/**
 * Removes a clipping object (a stencil group or a colored cap) from the scene
 * and disposes its own GPU resources so that repeated clipping does not leak
 * GPU memory. The stencil meshes share the live geometry of the clipped model,
 * therefore that geometry is not disposed here (it is owned by the model).
 * @param {THREE.Object3D} object The clipping object to remove
 * @param {THREE.Scene} scene The scene the object belongs to
 */
const disposeClippingObject = (object, scene) => {
  scene.remove(object);

  object.traverse((child) => {
    if (child.isMesh) {
      // Only dispose geometries created for the clipping itself. Shared model
      // geometries are flagged and must keep living with their source mesh.
      if (child.geometry && !child.userData.sharedGeometry) {
        child.geometry.dispose();
      }

      if (Array.isArray(child.material)) {
        child.material.forEach(disposeMaterial);
      } else {
        disposeMaterial(child.material);
      }
    }
  });
};

/**
 * Removes every clipping artifact currently in the scene.
 * @param {THREE.Scene} scene The scene to clean
 */
export const clearClippingObjects = (scene) => {
  const clippingObjects = scene.children.filter((object) => object.name === CLIPPING_GROUP_NAME || object.name.startsWith(CLIPPING_CAP_PREFIX));

  clippingObjects.forEach((object) => disposeClippingObject(object, scene));
};

/**
 * Resets the clipping configuration of every clippable mesh so that the model
 * is rendered complete again once the clipping is turned off.
 * @param {THREE.Scene} scene The scene containing the meshes
 */
export const resetMeshClipping = (scene) => {
  getClippableMeshes(scene).forEach((mesh) => {
    if (mesh.material) {
      mesh.material.clippingPlanes = [];
      mesh.material.clipIntersection = false;
    }
  });
};

/**
 * Turns off the clipping completely: removes all the clipping artifacts and
 * restores every mesh to its full geometry.
 * @param {THREE.Scene} scene The scene to restore
 */
export const clearClipping = (scene) => {
  clearClippingObjects(scene);
  resetMeshClipping(scene);
};

/**
 * Tells whether a clipping is currently active in the scene.
 * @param {THREE.Scene} scene The scene to inspect
 * @returns {Boolean} true if at least one clipping artifact is present
 */
export const hasClipping = (scene) =>
  scene.children.some((object) => object.name === CLIPPING_GROUP_NAME || object.name.startsWith(CLIPPING_CAP_PREFIX));

/**
 * Creates a stencil group that marks the section of a mesh cut by a plane.
 *
 * The stencil meshes use the current geometry of the mesh, therefore the
 * colored section always matches the latest shape (including offsets).
 * @param {String} name The name of the clipped mesh
 * @param {THREE.BufferGeometry} geometry The current geometry of the mesh
 * @param {THREE.Plane} plane The plane clipping the mesh
 * @param {THREE.Vector3} meshPosition The world position of the mesh
 * @param {Number} renderOrder The render order of the stencil meshes
 * @returns {THREE.Group} The stencil group
 */
export const createPlaneStencilGroup = (name, geometry, plane, meshPosition, renderOrder) => {
  const group = new THREE.Group();
  const baseMat = new THREE.MeshBasicMaterial();
  baseMat.depthWrite = false;
  baseMat.depthTest = false;
  baseMat.colorWrite = false;
  baseMat.stencilWrite = true;
  baseMat.stencilFunc = THREE.AlwaysStencilFunc;

  // back faces
  const mat0 = baseMat.clone();
  mat0.side = THREE.BackSide;
  mat0.clippingPlanes = [plane];
  mat0.stencilFail = THREE.IncrementWrapStencilOp;
  mat0.stencilZFail = THREE.IncrementWrapStencilOp;
  mat0.stencilZPass = THREE.IncrementWrapStencilOp;

  const mesh0 = new THREE.Mesh(geometry, mat0);
  mesh0.name = "back";
  mesh0.renderOrder = renderOrder;
  // The stencil must occupy the same world position as the clipped mesh so the
  // section overlays it exactly.
  mesh0.position.copy(meshPosition);
  // The stencil shares the live geometry of the clipped model: do not dispose
  // it when the clipping artifacts are removed.
  mesh0.userData.sharedGeometry = true;

  group.add(mesh0);

  // front faces
  const mat1 = baseMat.clone();
  mat1.side = THREE.FrontSide;
  mat1.clippingPlanes = [plane];
  mat1.stencilFail = THREE.DecrementWrapStencilOp;
  mat1.stencilZFail = THREE.DecrementWrapStencilOp;
  mat1.stencilZPass = THREE.DecrementWrapStencilOp;

  const mesh1 = new THREE.Mesh(geometry, mat1);
  mesh1.name = "front";
  mesh1.renderOrder = renderOrder;
  mesh1.position.copy(meshPosition);
  mesh1.userData.sharedGeometry = true;

  group.add(mesh1);
  group.name = "planeStencilGroup" + name;

  return group;
};

/**
 * Creates the colored plane that fills the section marked by the stencil.
 * @param {THREE.Plane[]} planes The planes used for the clipping
 * @param {THREE.Plane} plane The plane of this cap
 * @param {THREE.Color} color The color of the clipped mesh
 * @param {Number} renderOrder The render order of the cap
 * @param {Boolean} clipIntersection Whether the cap keeps the intersection
 * @returns {THREE.Mesh} The colored cap
 */
const createPlaneColored = (planes, plane, color, renderOrder, clipIntersection) => {
  const capMat = new THREE.MeshStandardMaterial({
    color: color,
    metalness: 0.1,
    roughness: 0.75,
    clipIntersection: clipIntersection,
    clippingPlanes: planes.filter((p) => p !== plane),
    side: THREE.DoubleSide,
    stencilWrite: true,
    stencilRef: 0,
    stencilFunc: THREE.NotEqualStencilFunc,
    stencilFail: THREE.ReplaceStencilOp,
    stencilZFail: THREE.ReplaceStencilOp,
    stencilZPass: THREE.ReplaceStencilOp,
  });
  const cap = new THREE.Mesh(new THREE.PlaneGeometry(1000, 1000), capMat);
  // clear the stencil buffer
  cap.onAfterRender = function (renderer) {
    renderer.clearStencil();
  };

  cap.renderOrder = renderOrder;
  return cap;
};

/**
 * Builds the clipping for the whole scene.
 *
 * Any previous clipping artifact is removed and disposed first, so the call is
 * idempotent and never leaves duplicate sections on screen. The stencil groups
 * are created from the current geometry of every clippable mesh, which keeps
 * the colored section aligned with the latest shape even after an offset.
 * @param {THREE.Scene} scene The scene to clip
 * @param {THREE.Plane[]} meshPlanes The planes applied to the meshes
 * @param {THREE.Plane[]} capPlanes The planes used to draw the colored caps
 * @param {Boolean} clipIntersection Whether the reverse (intersection) view is on
 */
export const applyClipping = (scene, meshPlanes, capPlanes, clipIntersection = false) => {
  // Remove any previous clipping so that only one section is ever displayed.
  clearClippingObjects(scene);

  const clippingGroup = new THREE.Group();
  clippingGroup.name = CLIPPING_GROUP_NAME;
  scene.add(clippingGroup);

  let renderOrder = 0;

  getClippableMeshes(scene).forEach((mesh) => {
    const geometry = mesh.geometry;
    const meshPosition = mesh.position ? mesh.position.clone() : new THREE.Vector3();

    meshPlanes.forEach((plane, index) => {
      const capPlane = capPlanes[index];

      const stencilGroup = createPlaneStencilGroup(mesh.name, geometry, plane, meshPosition, renderOrder);
      clippingGroup.add(stencilGroup);

      const cap = createPlaneColored(capPlanes, capPlane, mesh.material.color, renderOrder + 0.1, clipIntersection);
      cap.name = CLIPPING_CAP_PREFIX + mesh.name + "-" + index;
      scene.add(cap);

      capPlane.coplanarPoint(cap.position);
      cap.lookAt(cap.position.x - capPlane.normal.x, cap.position.y - capPlane.normal.y, cap.position.z - capPlane.normal.z);
      renderOrder++;
    });

    mesh.material.clippingPlanes = meshPlanes;
    mesh.material.clipIntersection = clipIntersection;
  });
};
