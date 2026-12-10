import React, { useEffect, useRef, useState } from "react";
import { useSelector } from "react-redux";
import * as THREE from "three";
import clipping from "../../assets/images/icons/white/cut-solid.svg";
import { getScene, getSceneModified } from "../../features/scene/sceneSlice";
import { applyClipping, clearClipping } from "../../utils/functions/clippingObject";
import Button from "../atoms/Button/Button";
import { Checkbox } from "../atoms/Checkbox/Checkbox";

export default function Clipping() {
  const scene = useSelector(getScene);
  const sceneModified = useSelector(getSceneModified);

  const [clipped, setClipped] = useState(false);
  const [negated, setNegated] = useState(false);
  const [globalClipping, setGlobalClipping] = useState(false);

  // The planes of the active clipping kept as immutable snapshots. Keeping the
  // references in a ref avoids stale closures when the clipping is rebuilt
  // (reverse view toggle, offset of a mesh).
  const planesOriginalRef = useRef([]);

  // The clipping button is disabled if there is only one plane
  useEffect(() => {
    setGlobalClipping(scene.children && scene.children.filter((object) => object.name.startsWith("Plane")).length <= 1);
  }, [sceneModified]);

  /**
   * Creates a plane as THREE.Plane from THREE.PlaneGeometry
   * Calculates the barycenter of the planes
   * Gets the distance from the plane and the barycenter
   * Negates only the plane with negative distance
   * @returns A list of planes with the correct targeting
   */
  const createPlanesAndNegated = () => {
    const planesGeometry = scene.children.filter((object) => object.name.startsWith("Plane"));
    const normals = [];
    const centers = [];

    const planes = [];

    planesGeometry.forEach((item) => {
      const plane = new THREE.Plane();
      const normal = new THREE.Vector3();
      const point = new THREE.Vector3();

      // Gets the centers of the planes
      const center = getCenterPoint(item);
      centers.push(center);

      // Creates the THREE.Plane from THREE.PlaneGeometry
      normal.set(0, 0, 1).applyQuaternion(item.quaternion);
      point.copy(item.position);
      plane.setFromNormalAndCoplanarPoint(normal, point);

      // Saves the normals of the planes
      normals.push(plane.normal);

      planes.push(plane);
    });

    // Calculates the barycenter of the planes
    const pointx = centers.reduce((prev, curr) => prev + curr.x, 0) / centers.length;
    const pointy = centers.reduce((prev, curr) => prev + curr.y, 0) / centers.length;
    const pointz = centers.reduce((prev, curr) => prev + curr.z, 0) / centers.length;
    const barycenter = new THREE.Vector3(pointx, pointy, pointz);

    const distances = [];

    // Gets the distance from the plane and the barycenter
    planes.forEach((item) => {
      distances.push(item.distanceToPoint(barycenter));
    });

    // Negates only the plane with negative distance
    distances.forEach((distance, index) => {
      if (distance < 0) {
        planes[index].negate();
      }
    });

    return planes;
  };

  /**
   * Gets the center of the mesh
   * @param {Object} mesh THREE.Mesh
   * @returns The center of the mesh
   */
  const getCenterPoint = (mesh) => {
    var geometry = mesh.geometry;
    geometry.computeBoundingBox();
    var center = new THREE.Vector3();
    geometry.boundingBox.getCenter(center);
    mesh.localToWorld(center);
    return center;
  };

  /**
   * Rebuilds the clipping with the current planes and the current geometry of
   * every mesh. Rebuilding from scratch keeps the section aligned with the
   * latest shape after an offset and never leaves duplicate sections.
   */
  const rebuildClipping = (isNegated) => {
    const originalPlanes = planesOriginalRef.current;
    const meshPlanes = isNegated ? originalPlanes.map((plane) => plane.clone().negate()) : originalPlanes;

    applyClipping(scene, meshPlanes, originalPlanes, isNegated);
  };

  /**
   * Turns the clipping on or off.
   */
  const clipMesh = () => {
    if (!clipped) {
      const createdPlanes = createPlanesAndNegated();

      planesOriginalRef.current = createdPlanes.map((item) => item.clone());

      applyClipping(scene, createdPlanes, createdPlanes, false);
      setNegated(false);
      setClipped(true);
    } else {
      clearClipping(scene);
      planesOriginalRef.current = [];
      setNegated(false);
      setClipped(false);
    }
  };

  /**
   * Switches between the standard clipping and the reverse view. The clipping
   * is rebuilt every time so the screen keeps a single, correct section.
   */
  const handleNegated = () => {
    if (!clipped || planesOriginalRef.current.length === 0) {
      return;
    }

    const nextNegated = !negated;
    rebuildClipping(nextNegated);
    setNegated(nextNegated);
  };

  // Rebuild the section from the stored planes whenever the geometry of a mesh
  // changes while the clipping is active (e.g. an offset mesh is created or
  // replaced). The custom event is emitted only by the editing tools, so plane
  // movements or other scene changes do not trigger an unwanted rebuild.
  useEffect(() => {
    const handleGeometryChanged = () => {
      if (clipped && planesOriginalRef.current.length > 0) {
        rebuildClipping(negated);
      }
    };

    window.addEventListener("precise:geometry-changed", handleGeometryChanged);
    return () => window.removeEventListener("precise:geometry-changed", handleGeometryChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipped, negated]);

  return (
    <div className="flex items-center">
      <Button typeClass="btn--img btn__icon" img={clipping} onClick={clipMesh} disabled={globalClipping} active={clipped} title="Clipping" />
      {clipped && (
        <span style={{ marginLeft: "10px" }}>
          <Checkbox label="Negated" onChange={handleNegated} checked={negated} className="text-white" />
        </span>
      )}
    </div>
  );
}
