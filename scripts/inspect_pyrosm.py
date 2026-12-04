"""Dev utility: inspect pyrosm network nodes/edges and graph output."""

from pyrosm import OSM

osm = OSM("data/pbf/Boulder.osm.pbf")

nodes, edges = osm.get_network(network_type="walking", nodes=True)
print("nodes:", len(nodes), "edges:", len(edges))
print("node cols:", list(nodes.columns))
print("edge cols:", list(edges.columns))
print(nodes.head(2).to_string())
print(edges[["u", "v", "length", "highway"]].head(3).to_string() if "u" in edges.columns else "NO u/v COLUMNS")
print("node geometry sample:", nodes.geometry.iloc[0])

print("\n--- get_graph ---")
G = osm.get_graph(network_type="walking")
print("graph type:", type(G))
print("nodes:", G.number_of_nodes(), "edges:", G.number_of_edges())
sample = list(G.edges(keys=True, data=True))[:2]
for u, v, k, d in sample:
    print("edge", u, v, k, "attrs:", sorted(d.keys()))
