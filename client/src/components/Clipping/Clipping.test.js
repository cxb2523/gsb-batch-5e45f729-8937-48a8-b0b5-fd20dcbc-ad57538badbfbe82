import React from "react";
import "@testing-library/jest-dom";
import { mount } from "enzyme";
import { Provider } from "react-redux";
import configureStore from "redux-mock-store";
import * as THREE from "three";

import Clipping from "./Clipping";
import { hasClipping } from "../../utils/functions/clippingObject";

const mockStore = configureStore([]);

/**
 * Builds a scene with an imported mesh and two clipping planes (the clipping
 * button is disabled with a single plane).
 */
const buildScene = () => {
  const scene = new THREE.Scene();

  const group = new THREE.Group();
  group.name = "Import";
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.MeshStandardMaterial({ color: 0xff0000 }));
  mesh.name = "GroupBone";
  group.add(mesh);
  scene.add(group);

  const planeMaterial = new THREE.MeshStandardMaterial();
  const plane1 = new THREE.Mesh(new THREE.PlaneGeometry(50, 50), planeMaterial);
  plane1.name = "Plane1";
  plane1.position.set(0, 0, 5);
  const plane2 = new THREE.Mesh(new THREE.PlaneGeometry(50, 50), planeMaterial.clone());
  plane2.name = "Plane2";
  plane2.position.set(0, 0, -5);
  scene.add(plane1);
  scene.add(plane2);

  return { scene, mesh };
};

const mountClipping = (store) =>
  mount(
    <Provider store={store}>
      <Clipping />
    </Provider>,
  );

describe("Clipping component", () => {
  let store;
  let scene;
  let mesh;

  beforeEach(() => {
    ({ scene, mesh } = buildScene());
    store = mockStore({ scene: { scene, sceneModified: false } });
  });

  const clickClippingButton = (wrapper) => {
    wrapper.find("Button").first().simulate("click");
  };

  it("enables the clipping button when at least two planes exist", () => {
    const wrapper = mountClipping(store);

    expect(wrapper.find("Button").first().prop("disabled")).toBe(false);
  });

  it("creates a single clipping section and clips the mesh on activation", () => {
    const wrapper = mountClipping(store);

    clickClippingButton(wrapper);

    expect(hasClipping(scene)).toBe(true);
    expect(scene.children.filter((object) => object.name === "ClippingGroup")).toHaveLength(1);
    expect(mesh.material.clippingPlanes).toHaveLength(2);
    expect(mesh.material.clipIntersection).toBe(false);
    // the reverse-view control is now visible
    expect(wrapper.find('input[type="checkbox"]').length).toBe(1);
    wrapper.unmount();
  });

  it("removes every clipping artifact and restores the model on deactivation", () => {
    const wrapper = mountClipping(store);

    clickClippingButton(wrapper);
    expect(hasClipping(scene)).toBe(true);

    clickClippingButton(wrapper);

    expect(hasClipping(scene)).toBe(false);
    expect(mesh.material.clippingPlanes).toEqual([]);
    expect(mesh.material.clipIntersection).toBe(false);
    wrapper.unmount();
  });

  it("toggling the reverse view keeps a single section and flips clipIntersection", () => {
    const wrapper = mountClipping(store);
    clickClippingButton(wrapper);

    const checkbox = wrapper.find('input[type="checkbox"]');
    checkbox.simulate("change");
    wrapper.update();

    expect(mesh.material.clipIntersection).toBe(true);
    // still exactly one section, no stacked duplicates
    expect(scene.children.filter((object) => object.name === "ClippingGroup")).toHaveLength(1);

    wrapper.find('input[type="checkbox"]').simulate("change");
    wrapper.update();

    expect(mesh.material.clipIntersection).toBe(false);
    expect(scene.children.filter((object) => object.name === "ClippingGroup")).toHaveLength(1);
    wrapper.unmount();
  });

  it("rebuilds the section from the current geometry on a geometry change event", () => {
    const wrapper = mountClipping(store);
    clickClippingButton(wrapper);

    const groupBefore = scene.children.find((object) => object.name === "ClippingGroup");

    // An offset tool reports that the geometry changed while clipping is active.
    window.dispatchEvent(new Event("precise:geometry-changed"));
    wrapper.update();

    const groupAfter = scene.children.find((object) => object.name === "ClippingGroup");
    expect(groupAfter).toBeDefined();
    expect(groupAfter).not.toBe(groupBefore);
    // only one section remains
    expect(scene.children.filter((object) => object.name === "ClippingGroup")).toHaveLength(1);
    expect(mesh.material.clippingPlanes).toHaveLength(2);
    wrapper.unmount();
  });
});
