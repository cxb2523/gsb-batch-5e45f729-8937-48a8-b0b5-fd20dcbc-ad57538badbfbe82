import PropTypes from "prop-types";
import React, { useRef, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js";
import offsetIcon from "../../assets/images/icons/black/pencil-ruler-solid.svg";
import { setLoading } from "../../features/loading/loadingSlice";
import { getScene } from "../../features/scene/sceneSlice";
import { findById } from "../../utils/common-utils";
import { getOffsetMesh } from "../../services/api";
import { createMeshFromObject } from "../../utils/functions/createMeshFromObject";
import { hasClipping } from "../../utils/functions/clippingObject";
import { isValidOffset } from "../../utils/functions/offsetValidation";
import Button from "../atoms/Button/Button";

export default function Offset({ meshId }) {
  const scene = useSelector(getScene);
  const dispatch = useDispatch();

  const [offset, setOffset] = useState("");

  // Every in-flight request gets an increasing id. Only the result of the
  // latest request is applied to the scene, so rapid consecutive operations
  // always leave the view matching the last action.
  const requestIdRef = useRef(0);
  // The number of requests still running, used to keep the loading indicator
  // visible until the last one completes (no flashing, no stuck spinner).
  const pendingCountRef = useRef(0);

  const meshToOffset = findById(meshId)(scene.children);

  const changeScale = (e) => {
    const { value } = e.target;
    setOffset(value);
  };

  /**
   * Removes an offset mesh from the scene and frees its GPU resources.
   * @param {THREE.Mesh} mesh The offset mesh to dispose
   */
  const disposeOffsetMesh = (mesh) => {
    if (!mesh) {
      return;
    }

    scene.remove(mesh);
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      mesh.material.dispose();
    }
  };

  const applyOffset = async () => {
    // Empty, "1" or non-numeric values are ignored: no new mesh is created and
    // the existing model is left untouched.
    if (!isValidOffset(offset) || !meshToOffset) {
      return;
    }

    const requestId = ++requestIdRef.current;
    pendingCountRef.current += 1;
    dispatch(setLoading(true));

    try {
      // 1. Export mesh as an ascii file
      const exporter = new STLExporter();
      const result = exporter.parse(meshToOffset, { binary: false });

      // 2. Creates mesh with offset
      const object = await getOffsetMesh(result, offset);

      // A newer request has been started in the meantime: drop this stale
      // result so the final scene matches the last operation.
      if (requestId !== requestIdRef.current) {
        return;
      }

      // The request failed on the server and returned no data: do not alter
      // the existing model.
      if (!object) {
        return;
      }

      const mesh = await createMeshFromObject(object);
      mesh.name = "Offset " + meshToOffset.name;

      // Replace any previous offset of the same mesh, disposing its resources
      // so repeated operations do not accumulate objects or leak memory.
      const previousOffset = scene.children.filter((item) => item.name === mesh.name);
      previousOffset.forEach((item) => disposeOffsetMesh(item));

      scene.add(mesh);

      // If a clipping is active, ask the clipping components to rebuild the
      // section from the current geometry so it stays aligned with the offset.
      if (hasClipping(scene)) {
        window.dispatchEvent(new Event("precise:geometry-changed"));
      }
    } catch (error) {
      // Never leave the loading indicator stuck on an unexpected failure.
      console.log(error);
    } finally {
      pendingCountRef.current = Math.max(0, pendingCountRef.current - 1);

      // The indicator is hidden as soon as no request is in flight, whichever
      // request settles last, so a stale response can never leave it stuck.
      if (pendingCountRef.current === 0) {
        dispatch(setLoading(false));
      }
    }
  };

  return (
    <>
      <div className="flex">
        <input type="number" className="mr-2 form__input px-1 py-0 text-base" step="0.1" value={offset} onChange={changeScale} />
        <Button typeClass="btn--img btn__icon-sm" img={offsetIcon} onClick={applyOffset} />
      </div>
    </>
  );
}

Offset.propTypes = {
  meshId: PropTypes.string.isRequired,
};
