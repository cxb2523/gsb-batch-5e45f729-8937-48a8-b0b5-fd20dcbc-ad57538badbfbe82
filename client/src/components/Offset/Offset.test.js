import React from "react";
import "@testing-library/jest-dom";
import { mount } from "enzyme";
import { Provider } from "react-redux";
import configureStore from "redux-mock-store";
import * as THREE from "three";

// Mock the heavy/ESM dependencies so the component can run under Jest.
jest.mock("three/examples/jsm/exporters/STLExporter.js", () => ({
  STLExporter: jest.fn().mockImplementation(() => ({
    parse: jest.fn().mockReturnValue("solid exported\nendsolid exported\n"),
  })),
}));

const mockGetOffsetMesh = jest.fn();
jest.mock("../../services/api", () => ({
  getOffsetMesh: (...args) => mockGetOffsetMesh(...args),
}));

const mockCreateMesh = jest.fn();
jest.mock("../../utils/functions/createMeshFromObject", () => ({
  createMeshFromObject: (...args) => mockCreateMesh(...args),
}));

const mockHasClipping = jest.fn();
jest.mock("../../utils/functions/clippingObject", () => ({
  hasClipping: (...args) => mockHasClipping(...args),
}));

import Offset from "./Offset";
import { setLoading } from "../../features/loading/loadingSlice";

const mockStore = configureStore([]);

const buildScene = () => {
  const scene = new THREE.Scene();
  const geometry = new THREE.BoxGeometry(10, 10, 10);
  const material = new THREE.MeshStandardMaterial({ color: 0xff0000 });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "GroupBone";
  scene.add(mesh);
  return { scene, mesh };
};

const mountOffset = (store, meshId) =>
  mount(
    <Provider store={store}>
      <Offset meshId={meshId} />
    </Provider>,
  );

describe("Offset component", () => {
  let store;
  let scene;
  let mesh;

  beforeEach(() => {
    jest.clearAllMocks();
    ({ scene, mesh } = buildScene());
    store = mockStore({ scene: { scene } });
    mockHasClipping.mockReturnValue(false);
  });

  const setInputValue = (wrapper, value) => {
    wrapper.find("input").simulate("change", { target: { value } });
  };

  const clickApply = (wrapper) => {
    wrapper.find("Button").simulate("click");
  };

  it("does nothing for an empty input: no request, no new mesh, no loading", () => {
    const wrapper = mountOffset(store, mesh.uuid);

    setInputValue(wrapper, "");
    clickApply(wrapper);

    expect(mockGetOffsetMesh).not.toHaveBeenCalled();
    expect(scene.children).toHaveLength(1);
    expect(store.getActions()).toEqual([]);
  });

  it("does nothing for the value 1 or a non numeric input", () => {
    const wrapper = mountOffset(store, mesh.uuid);

    setInputValue(wrapper, "1");
    clickApply(wrapper);
    setInputValue(wrapper, "abc");
    clickApply(wrapper);

    expect(mockGetOffsetMesh).not.toHaveBeenCalled();
    expect(scene.children).toHaveLength(1);
  });

  it("creates an offset mesh for a valid value and turns the loading off at the end", async () => {
    const offsetMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    mockCreateMesh.mockResolvedValue(offsetMesh);
    mockGetOffsetMesh.mockResolvedValue([{ face: 1, normal: [0, 0, 1], vertices: [] }]);

    const wrapper = mountOffset(store, mesh.uuid);
    setInputValue(wrapper, "2");
    clickApply(wrapper);

    expect(store.getActions()).toContainEqual(setLoading(true));

    await Promise.resolve();
    await Promise.resolve();

    expect(mockGetOffsetMesh).toHaveBeenCalledTimes(1);
    expect(scene.children.some((item) => item.name === "Offset GroupBone")).toBe(true);
    expect(store.getActions()).toContainEqual(setLoading(false));
    wrapper.unmount();
  });

  it("keeps only the result of the last of two rapid requests", async () => {
    const lastMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial());
    lastMesh.name = "Offset GroupBone";
    const staleMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    staleMesh.name = "Offset GroupBone";

    const makeDeferred = () => {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const apiCalls = [];
    const meshCalls = [];
    mockGetOffsetMesh.mockImplementation(() => {
      const deferred = makeDeferred();
      apiCalls.push(deferred);
      return deferred.promise;
    });
    mockCreateMesh.mockImplementation(() => {
      const deferred = makeDeferred();
      meshCalls.push(deferred);
      return deferred.promise;
    });

    const flush = () => Promise.resolve().then(() => Promise.resolve());

    const wrapper = mountOffset(store, mesh.uuid);
    setInputValue(wrapper, "2");
    clickApply(wrapper); // first request
    setInputValue(wrapper, "3");
    clickApply(wrapper); // second (newest) request
    await flush();

    expect(apiCalls).toHaveLength(2);

    // The newest request resolves first and its mesh is applied.
    apiCalls[1].resolve("second-data");
    await flush();
    expect(meshCalls).toHaveLength(1);
    meshCalls[0].resolve(lastMesh);
    await flush();

    expect(scene.children.filter((item) => item.name === "Offset GroupBone")).toEqual([lastMesh]);

    // The stale first request resolves afterwards but its result is dropped.
    apiCalls[0].resolve("first-data");
    await flush();

    const offsets = scene.children.filter((item) => item.name === "Offset GroupBone");
    expect(offsets).toHaveLength(1);
    expect(offsets[0]).toBe(lastMesh);
    expect(offsets[0]).not.toBe(staleMesh);
    // every request settled, so the indicator is hidden and never stuck
    expect(store.getActions()).toContainEqual(setLoading(false));
    wrapper.unmount();
  });

  it("does not alter the model when the offset request fails", async () => {
    mockGetOffsetMesh.mockResolvedValue(undefined);

    const wrapper = mountOffset(store, mesh.uuid);
    setInputValue(wrapper, "2");
    clickApply(wrapper);

    await Promise.resolve();
    await Promise.resolve();

    expect(scene.children).toHaveLength(1);
    // the loading indicator is not stuck
    expect(store.getActions()).toContainEqual(setLoading(false));
    wrapper.unmount();
  });

  it("asks the clipping to rebuild when a clipping is active", async () => {
    mockHasClipping.mockReturnValue(true);
    const offsetMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    mockCreateMesh.mockResolvedValue(offsetMesh);
    mockGetOffsetMesh.mockResolvedValue([{ face: 1, normal: [0, 0, 1], vertices: [] }]);

    const eventSpy = jest.spyOn(window, "dispatchEvent");
    const wrapper = mountOffset(store, mesh.uuid);
    setInputValue(wrapper, "2");
    clickApply(wrapper);

    await Promise.resolve();
    await Promise.resolve();

    expect(eventSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "precise:geometry-changed" }));
    eventSpy.mockRestore();
    wrapper.unmount();
  });
});
