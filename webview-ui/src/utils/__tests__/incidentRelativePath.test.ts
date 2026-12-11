import { getIncidentRelativeDir, getIncidentRelativePath } from "../incident";
import { Incident } from "@editor-extensions/shared";
import { expect } from "expect";

describe("getIncidentRelativePath", () => {
  const baseIncident: Incident = {
    uri: "",
    message: "Test message",
  };

  it("keeps the file's own casing (#514)", () => {
    const incident = {
      ...baseIncident,
      uri: "file:///home/user/coolstore/src/main/java/com/redhat/coolstore/service/ShoppingCartOrderProcessor.java",
    };
    const workspaceRoot = "file:///home/user/coolstore";

    expect(getIncidentRelativePath(incident, workspaceRoot)).toBe(
      "/src/main/java/com/redhat/coolstore/service/ShoppingCartOrderProcessor.java",
    );
  });

  it("keeps the casing of mixed-case directories", () => {
    const incident = { ...baseIncident, uri: "file:///home/user/project/src/Main/MyApp.ts" };
    const workspaceRoot = "file:///home/user/project";

    expect(getIncidentRelativePath(incident, workspaceRoot)).toBe("/src/Main/MyApp.ts");
  });

  it("strips the root when only the Windows drive letter casing differs", () => {
    const incident = {
      ...baseIncident,
      uri: "file:///c:/Users/John/project/src/OrderService.java",
    };
    const workspaceRoot = "file:///C:/Users/John/project";

    expect(getIncidentRelativePath(incident, workspaceRoot)).toBe("/src/OrderService.java");
  });

  it("handles Windows paths with backslashes", () => {
    const incident = {
      ...baseIncident,
      uri: "file:///C:\\Users\\John\\project\\src\\OrderService.java",
    };
    const workspaceRoot = "file:///C:/Users/John/project";

    expect(getIncidentRelativePath(incident, workspaceRoot)).toBe("/src/OrderService.java");
  });

  it("handles a workspace root with a trailing slash", () => {
    const incident = { ...baseIncident, uri: "file:///home/user/project/src/MyApp.ts" };
    const workspaceRoot = "file:///home/user/project/";

    expect(getIncidentRelativePath(incident, workspaceRoot)).toBe("/src/MyApp.ts");
  });

  it("returns the full path, in its own casing, for a file outside the workspace", () => {
    const incident = { ...baseIncident, uri: "file:///opt/Other/Lib.java" };
    const workspaceRoot = "file:///home/user/project";

    expect(getIncidentRelativePath(incident, workspaceRoot)).toBe("file:///opt/Other/Lib.java");
  });

  it("does not strip a sibling directory that shares the root's prefix", () => {
    const incident = { ...baseIncident, uri: "file:///work/app-tests/Main.java" };
    const workspaceRoot = "file:///work/app";

    expect(getIncidentRelativePath(incident, workspaceRoot)).toBe(
      "file:///work/app-tests/Main.java",
    );
  });
});

describe("getIncidentRelativeDir casing", () => {
  it("keeps the casing of mixed-case directories (#514)", () => {
    const incident: Incident = {
      uri: "file:///C:/Users/John/project/src/Main/Java/App.java",
      message: "Test message",
    };

    expect(getIncidentRelativeDir(incident, "file:///c:/Users/John/project")).toBe("src/Main/Java");
  });
});
