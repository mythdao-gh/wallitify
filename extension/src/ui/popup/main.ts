import { mount } from "svelte";
import "m3-svelte-styles";
import "m3-svelte-recommended-styles";
import Popup from "./Popup.svelte";

export default mount(Popup, { target: document.getElementById("app")! });
