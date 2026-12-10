import * as THREE from "three";
import { applyClipping, clearClipping, clearClippingObjects, getClippableMeshes, hasClipping, resetMeshClipping } from "./clippingObject";

/**
 * Builds a scene with an "Import" group containing one mesh and, optionally,
 * an offset mesh attached to the scene root.
 */
const buildScene = ({ withOffset = false } = {}) => {
  const scene = new THREE.Scene();
  const group = new THREE.Group();
  group.name = "Import";

  const geometry = new THREE.BoxGeometry(10, 10, 10);
  const material = new THREE.MeshStandardMaterial({ color: 0xff0000 });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "GroupBone";
  // Imported meshes are translated away from the origin on import.
  mesh.position.set(-10, 5, -3);
  group.add(mesh);
  scene.add(group);

  let offsetMesh = null;
  if (withOffset) {
    offsetMesh = new THREE.Mesh(new THREE.BoxGeometry(12, 12, 12), new THREE.MeshStandardMaterial({ color: 0x00ff00 }));
    offsetMesh.name = "Offset GroupBone";
    scene.add(offsetMesh);
  }

  return { scene, group, mesh, offsetMesh };
};

const countClippingObjects = (scene) =>
  scene.children.filter((object) => object.name === "ClippingGroup" || object.name.startsWith("Clipping")).length;

const countCaps = (scene) => scene.children.filter((object) => object.name.startsWith("Clipping") && object.name !== "ClippingGroup").length;

describe("clippingObject", () => {
  describe("getClippableMeshes", () => {
    it("returns the imported meshes", () => {
      const { scene, mesh } = buildScene();

      expect(getClippableMeshes(scene)).toEqual([mesh]);
    });

    it("includes the offset meshes so they cannot pierce the cut surface", () => {
      const { scene, mesh, offsetMesh } = buildScene({ withOffset: true });

      const clippable = getClippableMeshes(scene);

      expect(clippable).toContain(mesh);
      expect(clippable).toContain(offsetMesh);
      expect(clippable).toHaveLength(2);
    });
  });

  describe("applyClipping", () => {
    it("creates a single clipping group and one cap per mesh and plane", () => {
      const { scene, mesh } = buildScene();
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

      applyClipping(scene, [plane], [plane], false);

      const clippingGroup = scene.children.find((object) => object.name === "ClippingGroup");
      expect(clippingGroup).toBeDefined();
      // one stencil group for the single mesh/plane pair
      expect(clippingGroup.children).toHaveLength(1);
      // one colored cap
      expect(countCaps(scene)).toBe(1);
      // the mesh is clipped by the plane
      expect(mesh.material.clippingPlanes).toEqual([plane]);
      expect(mesh.material.clipIntersection).toBe(false);
      expect(hasClipping(scene)).toBe(true);
    });

    it("rebuilding replaces the previous clipping without leaving duplicates", () => {
      const { scene } = buildScene();
      const planeA = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
      const planeB = new THREE.Plane(new THREE.Vector3(1, 0, 0), 0);

      applyClipping(scene, [planeA], [planeA], false);
      const firstGroup = scene.children.find((object) => object.name === "ClippingGroup");

      applyClipping(scene, [planeB], [planeB], true);
      const secondGroup = scene.children.find((object) => object.name === "ClippingGroup");

      // only one clipping group exists and it is the rebuilt one
      expect(scene.children.filter((object) => object.name === "ClippingGroup")).toHaveLength(1);
      expect(secondGroup).not.toBe(firstGroup);
      // one cap only, no stacked sections
      expect(countCaps(scene)).toBe(1);
      expect(countClippingObjects(scene)).toBe(2); // group + cap
    });

    it("uses the current geometry of an offset mesh when rebuilding after an offset", () => {
      const { scene, offsetMesh } = buildScene({ withOffset: true });
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

      applyClipping(scene, [plane], [plane], false);

      const stencilGroups = scene.children.find((object) => object.name === "ClippingGroup").children;
      const offsetStencil = stencilGroups.find((stencilGroup) => {
        const backStencil = stencilGroup.children.find((child) => child.name === "back");
        return backStencil.geometry === offsetMesh.geometry;
      });

      // A stencil built from the current offset geometry exists.
      expect(offsetStencil).toBeDefined();
      const backStencil = offsetStencil.children.find((child) => child.name === "back");
      expect(backStencil.geometry).toBe(offsetMesh.geometry);
    });

    it("places each stencil at the same world position as its source mesh", () => {
      const { scene, mesh, offsetMesh } = buildScene({ withOffset: true });
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

      applyClipping(scene, [plane], [plane], false);

      const stencilGroups = scene.children.find((object) => object.name === "ClippingGroup").children;

      // the stencil of the translated imported mesh matches its position
      const importedStencil = stencilGroups.find((stencilGroup) => {
        const back = stencilGroup.children.find((child) => child.name === "back");
        return back.geometry === mesh.geometry;
      });
      importedStencil.children.forEach((stencilMesh) => {
        expect(stencilMesh.position.equals(mesh.position)).toBe(true);
      });

      // the stencil of the offset mesh (at the origin) matches its position too
      const offsetStencil = stencilGroups.find((stencilGroup) => {
        const back = stencilGroup.children.find((child) => child.name === "back");
        return back.geometry === offsetMesh.geometry;
      });
      offsetStencil.children.forEach((stencilMesh) => {
        expect(stencilMesh.position.equals(offsetMesh.position)).toBe(true);
      });
    });
  });

  describe("clearClipping", () => {
    it("removes every clipping artifact and restores the full model", () => {
      const { scene, mesh } = buildScene();
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

      applyClipping(scene, [plane], [plane], true);
      expect(hasClipping(scene)).toBe(true);

      clearClipping(scene);

      expect(hasClipping(scene)).toBe(false);
      expect(countClippingObjects(scene)).toBe(0);
      // the model is rendered complete again
      expect(mesh.material.clippingPlanes).toEqual([]);
      expect(mesh.material.clipIntersection).toBe(false);
    });

    it("does not destroy the geometry shared with the source mesh", () => {
      const { scene, mesh } = buildScene();
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

      applyClipping(scene, [plane], [plane], false);
      clearClippingObjects(scene);

      // the source geometry must still hold its vertex data after cleanup
      expect(mesh.geometry.attributes.position.count).toBeGreaterThan(0);
      expect(() => mesh.geometry.computeBoundingBox()).not.toThrow();
    });
  });

  describe("resetMeshClipping", () => {
    it("resets the clipping planes of every clippable mesh", () => {
      const { scene, mesh, offsetMesh } = buildScene({ withOffset: true });
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

      applyClipping(scene, [plane], [plane], true);
      resetMeshClipping(scene);

      expect(mesh.material.clippingPlanes).toEqual([]);
      expect(offsetMesh.material.clippingPlanes).toEqual([]);
      expect(mesh.material.clipIntersection).toBe(false);
      expect(offsetMesh.material.clipIntersection).toBe(false);
    });
  });
});
