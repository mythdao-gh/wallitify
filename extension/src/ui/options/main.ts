import { mount } from "svelte";
import "m3-svelte-styles";
import "m3-svelte-recommended-styles";
import Options from "./Options.svelte";

export default mount(Options, { target: document.getElementById("app")! });
