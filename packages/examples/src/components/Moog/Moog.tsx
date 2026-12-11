import { useCallback, useEffect, useRef } from "react";
import useAudioStore from "@/store/audio";
import { createMoogNode } from "clawdio";
import type { MoogNode } from "clawdio";

type Props = {
  resonance?: number;
  cutoff?: number;
};

const Moog = ({ resonance = 4, cutoff = 0.1 }: Props) => {
  const nodeRef = useRef<MoogNode | null>(null);
  // Latest props so the async node creation initializes the engine with the
  // current values. createMoogNode's positional order is (cutoff, resonance),
  // matching this component's props.
  const propsRef = useRef({ resonance, cutoff });
  propsRef.current = { resonance, cutoff };
  const { audioCtx, addAudioNode, removeAudioNode } = useAudioStore();

  const createNode = useCallback(async () => {
    const initial = propsRef.current;
    const node = await createMoogNode(
      audioCtx,
      initial.cutoff,
      initial.resonance
    );
    nodeRef.current = node;

    addAudioNode("moog", node.node);
  }, [addAudioNode, audioCtx]);

  useEffect(() => {
    if (!audioCtx || nodeRef.current) return;
    createNode();

    return () => {
      if (nodeRef.current) removeAudioNode("moog");
      nodeRef.current?.node.disconnect();
    };
  }, [audioCtx, createNode, removeAudioNode]);

  useEffect(() => {
    nodeRef.current?.setResonance(resonance);
  }, [resonance]);

  useEffect(() => {
    nodeRef.current?.setCutoff(cutoff);
  }, [cutoff]);

  return <></>;
};

export default Moog;
