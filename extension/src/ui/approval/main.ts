import { mount } from "svelte";
import "m3-svelte-styles";
import "m3-svelte-recommended-styles";
import Approval from "./Approval.svelte";

export default mount(Approval, { target: document.getElementById("app")! });
